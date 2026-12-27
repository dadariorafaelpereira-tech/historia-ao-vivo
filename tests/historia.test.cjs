// node --test --test-concurrency=1 tests/historia.test.cjs
// Requer playwright com Chromium. O HTML roda isolado, sem servidor nem dispositivos.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { chromium } = require("playwright");

const html = readFileSync(join(__dirname, "..", "index.html"), "utf8");
let browser;
before(async () => { browser = await chromium.launch({ headless: true, channel: process.env.PW_CHANNEL }); });
after(async () => { await browser?.close(); });

function instalarSimulacao(adiarSaude) {
  const f = window.sim = {
    envios: [], permissoes: [], gravadores: [], reconhecimentos: [], transcricoes: [],
    retomadas: [],
    saude: { ok: true, gemini_configured: true, image_supported: true, audio_supported: true },
  };
  const resposta = dados => ({ ok: true, json: async () => dados });
  window.fetch = async (url, { body } = {}) => {
    if (url === "/api/health") {
      if (adiarSaude) await new Promise(resolve => { f.liberarSaude = resolve; });
      return resposta(f.saude);
    }
    f.envios.push(url);
    if (url === "/api/evaluate-audio") {
      if (!(body.get("audio") instanceof Blob)) throw Error("WAV ausente");
      const dados = await new Promise((resolve, reject) => f.transcricoes.push({ resolve, reject }));
      return resposta(dados);
    }
    if (url === "/api/evaluate") {
      if (f.adiarTexto) await new Promise(resolve => { f.liberarTexto = resolve; });
      return resposta({ mode: "gemini" });
    }
    if (url === "/api/generate-image") {
      if (f.adiarImagem) await new Promise(resolve => { f.liberarImagem = resolve; });
      return resposta({ image_b64: "AAAA", image_ms: 20 });
    }
    throw Error("Rota inesperada");
  };
  Object.defineProperty(navigator, "mediaDevices", { value: {
    getUserMedia: () => new Promise((resolve, reject) => {
      const faixas = [0, 0];
      f.permissoes.push({
        faixas, reject,
        permitir: () => resolve({ getTracks: () => faixas.map((_, i) => ({ stop() { faixas[i]++; } })) }),
      });
    }),
  } });
  window.AudioContext = class {
    state = f.suspenso ? "suspended" : "running";
    sampleRate = 16000;
    async resume() {
      if (f.suspenso) await new Promise(resolve => f.retomadas.push(resolve));
    }
    close() { this.state = "closed"; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: {}, connect() {} }; }
    createScriptProcessor() {
      const gravador = {
        connect() {}, disconnect() {},
        amostra(nivel) {
          this.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(nivel) } });
        },
      };
      f.gravadores.push(gravador);
      return gravador;
    }
  };
  window.SpeechRecognition = class {
    constructor() { f.reconhecimentos.push(this); }
    start() { this.onstart?.(); }
    stop() {}
  };
}

async function abrir(t, adiarSaude = false) {
  const context = await browser.newContext({ serviceWorkers: "block", permissions: [] });
  const erros = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(erros, []);
  });
  const page = await context.newPage();
  page.on("pageerror", err => erros.push(err.message));
  await context.route("**/*", route => route.request().url() === "https://historia.invalid/"
    ? route.fulfill({ contentType: "text/html; charset=utf-8", body: html })
    : route.abort());
  await page.addInitScript(instalarSimulacao, adiarSaude);
  await page.clock.install({ time: new Date("2026-12-26T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-12-26T12:01:00Z"));
  await page.goto("https://historia.invalid/");
  const clicar = id => page.evaluate(id => document.getElementById(id).click(), id);
  const digitar = texto => page.locator("#story-input").fill(texto);
  const tempo = ms => page.clock.runFor(ms);
  const envios = () => page.evaluate(() => sim.envios);
  const estado = () => page.evaluate(() => ({
    texto: document.querySelector("#story-input").value,
    legenda: document.querySelector("#stage-caption").textContent,
    palco: document.querySelector("#json-output").textContent,
    paginas: document.querySelector("#story-gallery").childElementCount,
    microfone: document.querySelector("#mic-status").textContent,
  }));
  const iniciar = async () => {
    await clicar("btn-mic");
    await page.evaluate(() => sim.permissoes.at(-1).permitir());
  };
  const falar = async () => {
    await page.evaluate(() => sim.gravadores.at(-1).amostra(0.2));
    await tempo(500);
    await page.evaluate(() => sim.gravadores.at(-1).amostra(0));
  };
  return { page, clicar, digitar, tempo, envios, estado, iniciar, falar };
}

test("R25-01 simulador, troca de estilo e ilustração manual", async t => {
  const { page, clicar, digitar, tempo, envios, estado } = await abrir(t);
  await clicar("use-real-api");
  await digitar("A lua fictícia sobre a praia");
  await tempo(2000);
  assert.deepEqual(await envios(), []);
  assert.match((await estado()).palco, /simulator/);
  await page.locator(".style-btn").nth(1).evaluate(btn => btn.click());
  assert.deepEqual(await envios(), []);
  await clicar("btn-gen-image");
  assert.deepEqual(await envios(), ["/api/generate-image"]);
  assert.equal((await estado()).paginas, 1);
});

test("R25-01 escolher imagens automáticas é opcional e revogável", async t => {
  const { clicar, digitar, tempo, envios } = await abrir(t);
  await digitar("A chuva no parque");
  await tempo(2000);
  assert.deepEqual(await envios(), ["/api/evaluate"]);
  await clicar("auto-illustrate");
  await digitar("Outra frase da cena");
  await tempo(2000);
  assert.equal((await envios()).filter(x => x === "/api/generate-image").length, 1);
  const anteriores = await envios();
  await digitar("Uma frase que fica local");
  await clicar("use-real-api");
  await tempo(2000);
  assert.deepEqual(await envios(), anteriores);
});

test("R25-01 resposta tardia de saúde preserva a escolha local", async t => {
  const { page, clicar, digitar, tempo, envios } = await abrir(t, true);
  await clicar("use-real-api");
  await clicar("use-real-api");
  await digitar("Uma frase no simulador");
  await page.evaluate(() => sim.liberarSaude());
  await tempo(2000);
  assert.deepEqual(await envios(), []);
});

test("R25-01 desativar API bloqueia áudio pendente e cancela a autorização", async t => {
  const { page, clicar, envios } = await abrir(t);
  await clicar("auto-illustrate");
  await clicar("btn-mic");
  await clicar("use-real-api");
  await page.evaluate(() => sim.permissoes[0].permitir());
  assert.deepEqual(await page.evaluate(() => sim.permissoes[0].faixas), [1, 1]);
  await clicar("use-real-api");
  assert.equal(await page.locator("#auto-illustrate").isChecked(), false);
  assert.deepEqual(await envios(), []);
});

test("R25-02 cancelar durante a retomada do contexto de áudio", async t => {
  const { page, clicar, iniciar } = await abrir(t);
  await page.evaluate(() => { sim.suspenso = true; });
  await iniciar();
  await clicar("btn-reset");
  await page.evaluate(() => sim.retomadas.forEach(retomar => retomar()));
  assert.deepEqual(await page.evaluate(() => sim.permissoes[0].faixas), [1, 1]);
  assert.equal(await page.evaluate(() => sim.gravadores.length), 0);
  assert.equal(await page.locator(".mic-recording").count(), 0);
});

test("R25-02 autorização chega depois de reiniciar", async t => {
  const { page, clicar } = await abrir(t);
  await clicar("btn-mic");
  await clicar("btn-reset");
  await page.evaluate(() => sim.permissoes[0].permitir());
  assert.deepEqual(await page.evaluate(() => sim.permissoes[0].faixas), [1, 1]);
  assert.equal(await page.locator(".mic-recording").count(), 0);
  assert.equal(await page.evaluate(() => sim.gravadores.length), 0);
});

test("R25-02 uma permissão antiga não troca as faixas da nova captura", async t => {
  const { page, clicar, iniciar } = await abrir(t);
  await clicar("btn-mic");
  await clicar("btn-reset");
  await iniciar();
  await page.evaluate(() => sim.permissoes[0].permitir());
  assert.deepEqual(await page.evaluate(() => sim.permissoes.map(p => p.faixas)), [[1, 1], [0, 0]]);
  assert.equal(await page.locator(".mic-recording").count(), 1);
  await clicar("btn-mic");
  assert.deepEqual(await page.evaluate(() => sim.permissoes[1].faixas), [1, 1]);
});

test("R25-03 ignorar transcrição antiga sem bloquear a fila nova", async t => {
  const { page, clicar, iniciar, falar, envios, estado } = await abrir(t);
  await iniciar();
  await falar();
  await falar();
  assert.equal((await envios()).length, 1);
  await clicar("btn-reset");
  await iniciar();
  await falar();
  assert.equal((await envios()).length, 2);
  await page.evaluate(() => sim.transcricoes[1].resolve({ transcript: "Cena nova" }));
  const antes = await estado();
  assert.equal(antes.texto, "Cena nova");
  await page.evaluate(() => sim.transcricoes[0].resolve({
    transcript: "Cena antiga", toggles: { chuva: { action: "ativar", confidence: 1 } },
  }));
  assert.deepEqual(await estado(), antes);
  assert.deepEqual(await envios(), ["/api/evaluate-audio", "/api/evaluate-audio"]);
});

test("R25-03 preservar nova cena com transcrição anterior fora de hora", async t => {
  const { page, clicar, iniciar, falar, digitar, tempo, estado } = await abrir(t);
  await iniciar();
  await falar();
  await clicar("btn-reset");
  await digitar("A aventura na praia");
  await tempo(500);
  const antes = await estado();
  await page.evaluate(() => sim.transcricoes[0].resolve({
    transcript: "Cena anterior", toggles: { chuva: { action: "ativar", confidence: 1 } },
  }));
  assert.deepEqual(await estado(), antes);
});

test("R25-03 erro atrasado não altera a nova captura", async t => {
  const { page, clicar, iniciar, falar, estado } = await abrir(t);
  await iniciar();
  await falar();
  await clicar("btn-reset");
  await iniciar();
  const antes = await estado();
  await page.evaluate(() => sim.transcricoes[0].reject(Error("Resposta descartada")));
  assert.deepEqual(await estado(), antes);
});

test("R25-03 nova captura após parar não recebe a transcrição anterior", async t => {
  const { page, clicar, iniciar, falar, estado } = await abrir(t);
  await iniciar();
  await falar();
  await clicar("btn-mic");
  await iniciar();
  const antes = await estado();
  await page.evaluate(() => sim.transcricoes[0].resolve({ transcript: "Captura anterior" }));
  assert.deepEqual(await estado(), antes);
});

test("R25-03 imagem pendente no reinício não volta à galeria", async t => {
  const { page, clicar, digitar, estado } = await abrir(t);
  await page.evaluate(() => { sim.adiarImagem = true; });
  await digitar("História fictícia");
  await clicar("btn-gen-image");
  await clicar("btn-reset");
  const antes = await estado();
  await page.evaluate(() => sim.liberarImagem());
  assert.deepEqual(await estado(), antes);
});

test("R25-03 reinício descarta gravação parcial, parada normal envia o final", async t => {
  const { page, clicar, iniciar, envios } = await abrir(t);
  for (const acao of ["btn-reset", "btn-mic"]) {
    await iniciar();
    await page.evaluate(() => { for (let i = 0; i < 3; i++) sim.gravadores.at(-1).amostra(0.2); });
    await clicar(acao);
    assert.deepEqual(await envios(), acao === "btn-reset" ? [] : ["/api/evaluate-audio"]);
  }
});

test("R25-03 resultado do reconhecedor anterior não restaura texto", async t => {
  const { page, clicar, estado, tempo } = await abrir(t);
  await clicar("use-real-api");
  await clicar("btn-mic");
  await clicar("btn-reset");
  const antes = await estado();
  await page.evaluate(() => sim.reconhecimentos[0].onresult?.({ results: [[{ transcript: "Antiga" }]] }));
  await tempo(2000);
  assert.deepEqual(await estado(), antes);
});

test("R25-04 limpar aos 349 ms cancela as duas esperas", async t => {
  const { clicar, digitar, tempo, envios, estado, page } = await abrir(t);
  if (await page.locator("#auto-illustrate").count()) await clicar("auto-illustrate");
  await digitar("História fictícia da chuva");
  await tempo(349);
  await clicar("btn-clear-text");
  await tempo(2000);
  assert.deepEqual(await envios(), []);
  assert.equal((await estado()).texto, "");
  assert.doesNotMatch((await estado()).legenda, /fictícia/);
});

test("R25-04 limpar durante avaliação impede retorno e ilustração", async t => {
  const { clicar, digitar, tempo, envios, estado, page } = await abrir(t);
  await clicar("auto-illustrate");
  await page.evaluate(() => { sim.adiarTexto = true; });
  await digitar("Outra história fictícia");
  await tempo(400);
  await clicar("btn-clear-text");
  const antes = await estado();
  await page.evaluate(() => sim.liberarTexto());
  await tempo(2000);
  assert.deepEqual(await estado(), antes);
  assert.deepEqual(await envios(), ["/api/evaluate"]);
});

for (const [efeito, ativar, encerrar] of [
  ["chuva", "chuva", "sem chuva"],
  ["dragao_presente", "dragão", "dragão foi embora"],
  ["neve", "neve", "sem neve"],
  ["animal_presente", "cachorro", "cachorro foi embora"],
  ["heroi_presente", "herói", "sem herói"],
  ["personagens_voando", "voando", "pousaram"],
  ["arco_iris", "arco-íris", "sem arco-íris"],
]) {
  test("R25-05 " + encerrar + " com efeito desligado e ligado", async t => {
    const { clicar, digitar, tempo, estado, page } = await abrir(t);
    await clicar("use-real-api");
    for (const [texto, ativo] of [[encerrar, false], [ativar, true], [encerrar, false],
      [encerrar + " e então " + ativar, true], [ativar + " e então " + encerrar, false]]) {
      await digitar(texto);
      await tempo(400);
      assert.equal(JSON.parse((await estado()).palco).toggles[efeito].action, ativo ? "ativar" : "desativar");
      const extras = await page.locator("#pill-extras").textContent();
      assert.equal(extras !== "Sem extras", ativo);
    }
  });
}
