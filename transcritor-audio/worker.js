// Transcritor de áudios do WhatsApp (instância Evolution "bot-vendas").
//
// A Evolution chama POST /hook/<HOOK_TOKEN> a cada mensagem (evento MESSAGES_UPSERT,
// com base64 ligado). Quando chega no privado um áudio com mais de 15 segundos, a qualquer
// hora (ONLY_IN_WINDOW limita a dias úteis das 7:00 às 20:00), o Worker transcreve com o
// Whisper do Workers AI, faz um resumo e responde na mesma conversa, citando o áudio.
//
// Bindings:
//   AI               Workers AI
//   HOOK_TOKEN       segredo que vai na URL do webhook
//   EVOLUTION_APIKEY segredo: API key da Evolution (para enviar a mensagem)
//   EVOLUTION_URL    ex.: https://evolution.srv1662375.hstgr.cloud
//   INSTANCE         ex.: bot-vendas
//   OWNER_NUMBER     ex.: 556592657008 (recebe só os avisos do vigia da conexão)
//   STATE            KV: último evento e último reinício (vigia da conexão)

const TZ_OFFSET_HOURS = -4; // America/Cuiaba, sem horário de verão
const START_DATE = "2026-11-30";
const HOUR_START = 7;
const HOUR_END = 20; // até 20:00 inclusive
const ONLY_IN_WINDOW = false; // false = qualquer dia e horário
const MIN_SECONDS = 15; // só transcreve áudios com mais de 15 segundos
const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const LLM = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("ok");
    }
    if (request.method !== "POST" || url.pathname !== `/hook/${env.HOOK_TOKEN}`) {
      return new Response("not found", { status: 404 });
    }
    let payload;
    try {
      payload = await request.json();
    } catch {
      return new Response("bad json", { status: 400 });
    }
    // Responde rápido para a Evolution e processa em segundo plano.
    ctx.waitUntil(markAlive(env).catch(() => {}));
    ctx.waitUntil(handle(payload, env).catch((e) => console.error("erro:", e?.stack || e)));
    return new Response("accepted", { status: 202 });
  },

  // Vigia da conexão: roda a cada 15 minutos (cron do Worker).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(watchdog(env).catch((e) => console.error("vigia:", e?.stack || e)));
  },
};

// ---------- Vigia da conexão ----------
// 1. Se a instância não estiver "open", tenta reconectar.
// 2. Se estiver "open" mas sem nenhum evento há SILENCE_MIN minutos entre 8:00 e 20:00
//    (Cuiabá), trata como conexão travada e reinicia a instância.
// 3. Quando uma recuperação dá certo, avisa no "você mesmo". Se não der, fica registrado
//    no KV e nos logs (pelo WhatsApp não dá para avisar com a conexão caída).
const SILENCE_MIN = 120;
const RESTART_COOLDOWN_MIN = 120;
const HEARTBEAT_EVERY_MIN = 5;

async function markAlive(env) {
  if (!env.STATE) return;
  const last = Number(await env.STATE.get("ultimo_evento")) || 0;
  if (Date.now() - last > HEARTBEAT_EVERY_MIN * 60000) {
    await env.STATE.put("ultimo_evento", String(Date.now()));
  }
}

async function evo(env, method, path) {
  const r = await fetch(`${env.EVOLUTION_URL}${path}`, { method, headers: { apikey: env.EVOLUTION_APIKEY } });
  const t = await r.text();
  try { return { ok: r.ok, status: r.status, json: JSON.parse(t) }; } catch { return { ok: r.ok, status: r.status, json: null }; }
}

async function state(env) {
  const r = await evo(env, "GET", `/instance/connectionState/${env.INSTANCE}`);
  return r.json?.instance?.state || `erro ${r.status}`;
}

export async function watchdog(env, now = new Date()) {
  const st = await state(env);
  const lastEvent = Number(await env.STATE?.get("ultimo_evento")) || 0;
  const lastRestart = Number(await env.STATE?.get("ultimo_reinicio")) || 0;
  const silentMin = lastEvent ? (now.getTime() - lastEvent) / 60000 : Infinity;
  const local = new Date(now.getTime() + TZ_OFFSET_HOURS * 3600 * 1000);
  const daytime = local.getUTCHours() >= 8 && local.getUTCHours() < 20;
  const cooled = now.getTime() - lastRestart > RESTART_COOLDOWN_MIN * 60000;

  let motivo = null;
  if (st !== "open") motivo = `estado "${st}"`;
  else if (daytime && lastEvent && silentMin > SILENCE_MIN) motivo = `sem mensagens há ${Math.round(silentMin)} min`;

  const log = { estado: st, silencio_min: Number.isFinite(silentMin) ? Math.round(silentMin) : null, motivo };
  if (!motivo || !cooled) {
    console.log(JSON.stringify({ vigia: "ok", ...log, aguardando: !!motivo && !cooled }));
    return log;
  }

  await env.STATE?.put("ultimo_reinicio", String(now.getTime()));
  if (st === "open") await evo(env, "POST", `/instance/restart/${env.INSTANCE}`);
  else await evo(env, "GET", `/instance/connect/${env.INSTANCE}`);
  await new Promise((r) => setTimeout(r, 8000));
  const after = await state(env);
  const ok = after === "open";
  const record = { quando: now.toISOString(), motivo, depois: after, ok };
  await env.STATE?.put("ultimo_incidente", JSON.stringify(record));
  console.log(JSON.stringify({ vigia: "reinicio", ...record }));
  if (ok) {
    await env.STATE?.put("ultimo_evento", String(Date.now()));
    await sendText(
      env.OWNER_NUMBER,
      `🔧 *Transcritor:* a conexão do WhatsApp parecia travada (${motivo}) e foi reiniciada às ${formatLocal(now)}. Já está funcionando.`,
      null,
      env,
    ).catch(() => {});
  }
  return record;
}

export async function handle(payload, env, now = new Date()) {
  const event = String(payload?.event || "").toLowerCase().replace(/_/g, ".");
  if (event !== "messages.upsert") return { skip: "evento" };

  const items = Array.isArray(payload.data) ? payload.data : [payload.data];
  const results = [];
  for (const data of items) {
    const r = await handleMessage(data, env, now);
    console.log(JSON.stringify({
      resultado: r,
      tipo: data?.messageType,
      fromMe: data?.key?.fromMe,
      jid: String(data?.key?.remoteJid || "").replace(/^\d+(?=\d{4}@)/, "***"),
      chaves: Object.keys(data?.message || {}),
    }));
    results.push(r);
  }
  return results;
}

async function handleMessage(data, env, now) {
  const key = data?.key || {};
  const jid = String(key.remoteJid || "");
  if (key.fromMe) return { skip: "enviada por mim" };
  if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return { skip: "não é privado" };

  const inner = unwrap(data?.message);
  const audio = inner?.audioMessage;
  if (!audio) return { skip: "não é áudio" };
  if (audio.seconds != null && Number(audio.seconds) <= MIN_SECONDS) return { skip: "áudio curto" };

  const sentAt = data.messageTimestamp ? new Date(Number(data.messageTimestamp) * 1000) : now;
  if (ONLY_IN_WINDOW && !inWindow(sentAt)) return { skip: "fora do horário" };

  // A Evolution às vezes avisa a mesma mensagem duas vezes: processa cada áudio uma vez só.
  if (key.id && (await alreadySeen(key.id))) return { skip: "repetido" };

  const base64 = data.message.base64 || data.base64;
  let text;
  if (!base64) {
    text = await fetchAndTranscribe(data, env);
  } else {
    text = await transcribe(base64, env);
  }

  const number = phoneOf(key, jid);
  const seconds = audio.seconds ? ` (${audio.seconds}s)` : "";

  // Se não conseguir transcrever, não manda nada para o contato.
  if (!text) return { skip: "falha na transcrição", number };

  const { resumo, palavras } = await summarize(text, env);
  const msg =
    `🎙️ *Transcrição do áudio*${seconds}\n\n` +
    `*Resumo:*\n${resumo}\n\n` +
    (palavras ? `*Palavras-chave:* ${palavras}\n\n` : "") +
    `*Transcrição completa:*\n${text}`;

  // Responde na mesma conversa em que o áudio chegou, citando o áudio.
  const to = number || jid;
  await sendText(to, msg, { key: { id: key.id, remoteJid: jid, fromMe: false }, message: { audioMessage: {} } }, env);
  return { sent: true, number: to, chars: text.length };
}

async function alreadySeen(id) {
  try {
    const cache = caches.default;
    const req = new Request(`https://dedupe.local/${encodeURIComponent(id)}`);
    if (await cache.match(req)) return true;
    await cache.put(req, new Response("1", { headers: { "Cache-Control": "max-age=86400" } }));
  } catch {
    // Sem cache (ex.: testes locais): segue normalmente.
  }
  return false;
}

function unwrap(m) {
  // Áudios em conversas temporárias ou de visualização única vêm embrulhados.
  for (let i = 0; i < 4 && m; i++) {
    const w = m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.documentWithCaptionMessage;
    if (!w?.message) break;
    m = { ...w.message, base64: m.base64 };
  }
  return m;
}

export function inWindow(date) {
  const local = new Date(date.getTime() + TZ_OFFSET_HOURS * 3600 * 1000);
  const ymd = local.toISOString().slice(0, 10);
  if (ymd < START_DATE) return false;
  const dow = local.getUTCDay(); // 0 = domingo
  if (dow === 0 || dow === 6) return false;
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return minutes >= HOUR_START * 60 && minutes <= HOUR_END * 60;
}

function formatLocal(date) {
  const l = new Date(date.getTime() + TZ_OFFSET_HOURS * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(l.getUTCDate())}/${p(l.getUTCMonth() + 1)} ${p(l.getUTCHours())}:${p(l.getUTCMinutes())}`;
}

function phoneOf(key, jid) {
  const alt = key.remoteJidAlt || key.senderPn || "";
  const src = alt.endsWith("@s.whatsapp.net") ? alt : jid;
  return src.split("@")[0];
}

async function fetchAndTranscribe(data, env) {
  // Plano B, caso o webhook venha sem base64: pede o arquivo à Evolution.
  const r = await fetch(`${env.EVOLUTION_URL}/chat/getBase64FromMediaMessage/${env.INSTANCE}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: env.EVOLUTION_APIKEY },
    body: JSON.stringify({ message: { key: data.key }, convertToMp4: false }),
  });
  if (!r.ok) {
    console.error("getBase64 falhou", r.status, await r.text());
    return null;
  }
  const j = await r.json();
  return j.base64 ? transcribe(j.base64, env) : null;
}

async function transcribe(base64, env) {
  try {
    const out = await env.AI.run(WHISPER, { audio: base64, language: "pt", task: "transcribe" });
    const text = (out?.text || "").trim();
    return text || null;
  } catch (e) {
    console.error("whisper falhou", e?.message || e);
    return null;
  }
}

async function summarize(text, env) {
  const fallback = { resumo: "(resumo indisponível)", palavras: "" };
  try {
    const out = await env.AI.run(LLM, {
      messages: [
        {
          role: "system",
          content:
            "Você resume áudios de WhatsApp. O resumo será enviado na própria conversa, " +
            "então a pessoa que gravou o áudio vai ler. Escreva em português do Brasil, " +
            "neutro, em terceira pessoa e sem citar nomes (ex.: 'Pede...', 'Informa que...'). " +
            "Não sugira ações, não dê opiniões e não invente nada que não esteja na transcrição. " +
            "Responda EXATAMENTE neste formato, em duas linhas e sem mais nada:\n" +
            "RESUMO: <no máximo 3 frases curtas com o essencial: o que foi dito, pedido ou decidido, prazos e valores>\n" +
            "PALAVRAS-CHAVE: <3 a 6 palavras ou expressões curtas, separadas por vírgula>",
        },
        { role: "user", content: `Transcrição do áudio:\n\n${text}` },
      ],
      max_tokens: 300,
    });
    return parseSummary(out?.response || "") || fallback;
  } catch (e) {
    console.error("resumo falhou", e?.message || e);
    return fallback;
  }
}

export function parseSummary(raw) {
  const t = String(raw).replace(/\*\*/g, "").trim();
  if (!t) return null;
  const kw = t.match(/PALAVRAS[- ]CHAVE\s*:\s*([\s\S]+)$/i);
  let resumo = (kw ? t.slice(0, kw.index) : t).replace(/^\s*\**RESUMO\**\s*:\s*/i, "").trim();
  const palavras = kw ? kw[1].replace(/\s*\n\s*/g, " ").replace(/\.\s*$/, "").trim() : "";
  return { resumo: resumo || "(resumo indisponível)", palavras };
}

async function sendText(number, text, quoted, env) {
  const body = { number, text };
  if (quoted?.key?.id) body.quoted = quoted;
  const r = await fetch(`${env.EVOLUTION_URL}/message/sendText/${env.INSTANCE}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: env.EVOLUTION_APIKEY },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`sendText ${r.status}: ${await r.text()}`);
}
