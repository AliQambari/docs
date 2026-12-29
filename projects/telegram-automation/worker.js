// Telegram publisher bot + MCP server (Cloudflare Workers + D1)
// Secrets: BOT_TOKEN, SECRET, OWNER_ID, CHANNEL_ID (comma separated, first = default)
// D1 binding: DB

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const METHODS = {
  photo: "sendPhoto",
  video: "sendVideo",
  document: "sendDocument",
  audio: "sendAudio",
  voice: "sendVoice",
  animation: "sendAnimation",
};

const MIME_MAP = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", gif: "image/gif", mp4: "video/mp4",
  mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4",
  ogg: "audio/ogg", pdf: "application/pdf", txt: "text/plain",
  zip: "application/zip", csv: "text/csv",
};

function guessMime(filename = "") {
  const ext = filename.split(".").pop()?.toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

function cleanBase64(str) {
  return String(str || "").replace(/\s/g, "");
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram: ${data.description}`);
  return data.result;
}

async function initDb(env) {
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY, type TEXT, file_id TEXT, name TEXT)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS schedule (id INTEGER PRIMARY KEY AUTOINCREMENT, run_at INTEGER, tool TEXT, args TEXT, error TEXT)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS uploads (id TEXT, part INTEGER, content TEXT, created_at INTEGER, PRIMARY KEY (id, part))"
    ),
  ]);
}

async function ensureUploadsTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS uploads (id TEXT, part INTEGER, content TEXT, created_at INTEGER, PRIMARY KEY (id, part))"
  ).run();
}

// ---------- files sent to the bot ----------
async function onUpdate(env, update) {
  const m = update.message;
  if (!m || m.chat?.type !== "private" || !m.from) return;
  const reply = (text) => tg(env, "sendMessage", { chat_id: m.chat.id, text });

  if (String(m.from.id) !== String(env.OWNER_ID).trim()) {
    if (m.text === "/start") await reply(`Your ID: ${m.from.id}`);
    return;
  }

  // animation must be checked before document (GIFs carry both)
  const type = ["animation", "photo", "video", "audio", "voice", "document"].find((t) => m[t]);
  if (!type) return reply("عکس، ویدیو یا فایل بفرست. کپشنی که بنویسی اسم آن می‌شود.");

  const file = type === "photo" ? m.photo.at(-1) : m[type];
  if (!file?.file_id) return reply("خطا در دریافت فایل.");
  const name = m.caption || file.file_name || "";

  await env.DB.prepare(
    "INSERT OR REPLACE INTO media (id, type, file_id, name) VALUES (?, ?, ?, ?)"
  ).bind(m.message_id, type, file.file_id, name).run();

  await reply(`ذخیره شد ✅ شماره: ${m.message_id}`);
}

// ---------- posting ----------
function target(env, chatId) {
  const allowed = String(env.CHANNEL_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowed.length) throw new Error("CHANNEL_ID is not configured");
  const id = chatId ? String(chatId).trim() : allowed[0];
  if (!allowed.includes(id)) {
    throw new Error(`Channel not allowed. Allowed: ${allowed.join(", ")}`);
  }
  return id;
}

async function resolveMedia(env, item) {
  if (item.media_id) {
    const row = await env.DB.prepare("SELECT type, file_id FROM media WHERE id = ?")
      .bind(item.media_id)
      .first();
    if (!row) throw new Error(`No saved media with id ${item.media_id}`);
    return { type: row.type, source: row.file_id };
  }
  if (item.url && item.type) return { type: item.type, source: item.url };
  throw new Error("Give media_id, or url together with type");
}

// ---------- Markdown -> Telegram HTML ----------
// Supports: ```lang code blocks```, `inline code`, **bold**.
// Everything else is escaped, so <, > and & in text or code never break parsing.
const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Bidi fix for mixed Persian/English text:
// - RLM at the start of every line containing RTL text forces an RTL paragraph
// - each Latin run (and inline code) is wrapped in LRI..PDI so neighbouring
//   punctuation like ( ) : , resolves against the RTL context, not the English text
const RLM = "\u200F", LRI = "\u2066", PDI = "\u2069";
const HAS_RTL = /[\u0590-\u08FF]/;
const LATIN_RUN = /[A-Za-z0-9](?:[A-Za-z0-9 _.\-+#/@':]*[A-Za-z0-9])?/g;

function formatLine(line) {
  const rtl = HAS_RTL.test(line);
  const html = line
    .split(/(`[^`\n]+`)/) // odd indexes = inline code
    .map((seg, i) => {
      if (i % 2) {
        const code = `<code>${escapeHtml(seg.slice(1, -1))}</code>`;
        return rtl ? LRI + code + PDI : code;
      }
      const t = rtl ? seg.replace(LATIN_RUN, (m) => LRI + m + PDI) : seg;
      return escapeHtml(t).replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
    })
    .join("");
  return rtl ? RLM + html : html;
}

const formatInline = (s) => s.split("\n").map(formatLine).join("\n");

function mdToTelegramHtml(text) {
  const out = [];
  let last = 0;
  const fence = /```(?:([\w+-]+)\n|\n?)([\s\S]*?)```/g;
  let m;

  while ((m = fence.exec(text)) !== null) {
    out.push(formatInline(text.slice(last, m.index)));
    const cls = m[1] ? ` class="language-${m[1]}"` : "";
    out.push(`<pre><code${cls}>${escapeHtml(m[2].replace(/\s+$/, ""))}</code></pre>`);
    last = fence.lastIndex;
  }
  out.push(formatInline(text.slice(last)));

  // Telegram already puts spacing around <pre>; avoid doubled blank lines
  return out
    .join("")
    .replace(/\n{2,}<pre>/g, "\n<pre>")
    .replace(/<\/pre>\n{2,}/g, "</pre>\n");
}

const PARSE_ERROR = /can't parse entities|unsupported start tag|can't find end/i;

const POSTERS = {
  async send_text(env, a) {
    if (typeof a.text !== "string" || !a.text.trim()) throw new Error("text is required");

    const chat_id = target(env, a.chat_id);
    const link_preview_options = { is_disabled: true };

    try {
      const r = await tg(env, "sendMessage", {
        chat_id,
        text: mdToTelegramHtml(a.text),
        parse_mode: "HTML",
        link_preview_options,
      });
      return { message_id: r.message_id };
    } catch (e) {
      // Fallback: if Telegram rejects the HTML, send the raw text instead of losing the post
      if (!PARSE_ERROR.test(String(e.message))) throw e;
      const r = await tg(env, "sendMessage", { chat_id, text: a.text, link_preview_options });
      return { message_id: r.message_id, fallback: "plain" };
    }
  },
  async send_media(env, a) {
    const m = await resolveMedia(env, a);
    if (!METHODS[m.type]) throw new Error(`Unknown type ${m.type}`);
    const payload = { chat_id: target(env, a.chat_id), [m.type]: m.source };
    if (a.caption) payload.caption = a.caption;
    const r = await tg(env, METHODS[m.type], payload);
    return { message_id: r.message_id };
  },
  async send_album(env, a) {
    if (!Array.isArray(a.items) || a.items.length < 2 || a.items.length > 10) {
      throw new Error("items must contain 2-10 media entries");
    }
    const media = [];
    for (const [i, item] of a.items.entries()) {
      const m = await resolveMedia(env, item);
      media.push({
        type: m.type,
        media: m.source,
        ...(i === 0 && a.caption ? { caption: a.caption } : {}),
      });
    }
    const r = await tg(env, "sendMediaGroup", {
      chat_id: target(env, a.chat_id),
      media,
    });
    return { message_ids: r.map((x) => x.message_id) };
  },
};

const MAX_BYTES = 50_000_000;
const MAX_CHARS = 4 * Math.ceil(MAX_BYTES / 3);
const TTL = 24 * 3600_000;

async function prepareTransfers(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS transfers_v2 (
    id TEXT PRIMARY KEY, config TEXT NOT NULL, state TEXT DEFAULT 'open',
    touched INTEGER NOT NULL, receipt TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS chunks_v2 (
    id TEXT REFERENCES transfers_v2(id) ON DELETE CASCADE,
    part INTEGER, content TEXT NOT NULL, PRIMARY KEY(id,part))`).run();
}

// Plan bounded D1 reads without returning the full file to JS.
async function sendStored(sql, env, id, total, type, filename, destination, caption, expected, limit, started) {
  const {results} = await sql(`SELECT part,length(CAST(content AS BLOB)) AS n
    FROM chunks_v2 WHERE id=? ORDER BY part`,id).all();
  const pages = [];
  let chars = 0, pageChars = 0;
  for (const {part,n} of results) {
    if (!pageChars || pageChars + n > 2_500_000) {
      pages.push([part,part]);
      pageChars = 0;
    }
    pages.at(-1)[1] = part;
    chars += n;
    pageChars += n;
  }
  const last = await sql("SELECT substr(content,-2) AS tail FROM chunks_v2 WHERE id=? AND part=?",id,total).first();
  const padding = last?.tail.endsWith("==") ? 2 : last?.tail.endsWith("=") ? 1 : 0;
  const size = Math.floor((chars-padding)*3/4);
  if (!last || results.length !== total || (chars-padding)%4 === 1 ||
      (padding && chars%4) || !size || size > limit || (expected && expected !== size))
    throw new Error("Invalid base64 length, size mismatch or upload too large. Start with a new upload_id.");

  const boundary = "tg-" + crypto.randomUUID();
  const encoder = new TextEncoder();
  const field = (name,value) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const safeName = filename.replace(/[\x00-\x1f"\\/]/g,"_");
  const head = encoder.encode(field("chat_id",destination) + (caption ? field("caption",caption) : "") +
    `--${boundary}\r\nContent-Disposition: form-data; name="${type}"; filename="${safeName}"\r\n` +
    `Content-Type: ${guessMime(filename)}\r\n\r\n`);
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const stream = new FixedLengthStream(head.length + size + tail.length);
  const writer = stream.writable.getWriter();
  async function pump() {
    try {
      await writer.write(head);
      let carry = "";
      for (const [first,end] of pages) {
        const {results: rows} = await sql(`SELECT content FROM chunks_v2
          WHERE id=? AND part BETWEEN ? AND ? ORDER BY part`,id,first,end).all();
        const text = carry + rows.map(row => row.content).join("");
        const cut = end === total ? text.length : text.length - text.length%4;
        carry = text.slice(cut);
        const block = text.slice(0,cut);
        await writer.write(Uint8Array.fromBase64 ? Uint8Array.fromBase64(block) : decodeBase64(block));
      }
      await writer.write(tail);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  }
  started();
  const request = fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${METHODS[type]}`, {
    method:"POST", headers:{"Content-Type":"multipart/form-data; boundary="+boundary},
    body:stream.readable
  });
  const [res] = await Promise.all([request,pump()]);
  return {data:await res.json(),size};
}

async function uploadFile(env, a) {
  const db = env.DB;
  const { upload_id: id, part, total_parts: total, filename } = a;
  if (typeof id !== "string" || !id.trim() || id.length > 128 ||
      typeof filename !== "string" || !filename.trim() || filename.length > 255)
    throw new Error("Provide a unique upload_id and filename");
  if (!Number.isInteger(total) || total < 1 || total > 2048 ||
      !Number.isInteger(part) || part < 1 || part > total)
    throw new Error("Require 1 <= part <= total_parts <= 2048");
  if (typeof a.content !== "string" || a.content.length > 524288)
    throw new Error("Send up to 524288 base64 characters per part");
  const chunk = cleanBase64(a.content);
  if (!chunk || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk) ||
      (part !== total && chunk.includes("=")))
    throw new Error("Invalid base64. Split one encoded file, padding only at the end.");
  if (a.expected_bytes != null && (!Number.isInteger(a.expected_bytes) ||
      a.expected_bytes < 1 || a.expected_bytes > MAX_BYTES))
    throw new Error("expected_bytes must be 1 to 50000000");
  for (const key of ["publish", "as_photo", "as_video"])
    if (a[key] !== undefined && typeof a[key] !== "boolean")
      throw new Error(key + " must be boolean");
  const destination = a.publish ? target(env, a.chat_id) : String(env.OWNER_ID).trim();
  if (a.as_photo && a.as_video) throw new Error("Choose photo or video");
  if (a.as_video && !/\.mp4$/i.test(filename)) throw new Error("Native video requires MP4");
  const type = a.as_photo ? "photo" : a.as_video ? "video" : "document";
  const limit = a.as_photo ? 10_000_000 : MAX_BYTES;
  if (a.expected_bytes > limit) throw new Error("Photo exceeds 10 MB");
  const caption = a.caption ?? "";
  if (typeof caption !== "string" || [...caption].length > 1024)
    throw new Error("Caption must be at most 1024 characters");
  const config = JSON.stringify([filename,total,destination,!!a.publish,type,caption,a.expected_bytes ?? null]);
  await prepareTransfers(db);
  const sql = (q,...args) => db.prepare(q).bind(...args);
  const now = Date.now();
  await sql(`INSERT OR IGNORE INTO transfers_v2(id,config,touched) VALUES(?,?,?)`,
    id,config,now).run();
  const session = await sql("SELECT * FROM transfers_v2 WHERE id=?",id).first();
  if (!session || session.config !== config)
    throw new Error("Use identical options on every part or start with a new upload_id");
  if (session.receipt) return JSON.parse(session.receipt);
  if (session.state !== "open") throw new Error("Delivery in progress or uncertain. Check Telegram before resending.");
  await sql(`UPDATE transfers_v2 SET touched=? WHERE id=? AND state='open'`,now,id).run();
  // Only inspect lengths until the last missing part arrives.
  await sql(`INSERT OR IGNORE INTO chunks_v2(id,part,content)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM transfers_v2 WHERE id=? AND state='open' AND config=?)
    AND (SELECT COALESCE(SUM(length(CAST(content AS BLOB))),0) FROM chunks_v2 WHERE id=?) <= ?`,
    id,part,chunk,id,config,id,MAX_CHARS-chunk.length).run();
  const progress = await sql(`SELECT count(*) AS received,
    (SELECT content=? FROM chunks_v2 WHERE id=? AND part=?) AS matches
    FROM chunks_v2 WHERE id=?`,chunk,id,part,id).first();
  if (!progress.matches) throw new Error("Conflicting part, size limit exceeded or upload already closed");
  if (progress.received < total) return {received:progress.received,of:total};
  const claim = await sql(`UPDATE transfers_v2 SET state='sending'
    WHERE id=? AND state='open' AND config=?`,id,config).run();
  if (!claim.meta.changes) throw new Error("Already processing. Retry same part for receipt.");
  let sent = false;
  try {
    const {data,size} = await sendStored(sql,env,id,total,type,filename,destination,
      a.publish ? caption : "",a.expected_bytes,limit,() => { sent = true; });
    if (data.ok === false) {
      sent = false;
      const wait = data.parameters?.retry_after;
      throw new Error("Telegram: " + data.description + (wait ? " Retry in " + wait + " seconds." : ""));
    }
    const m = data.result;
    const result = a.publish ? {message_id:m.message_id,chat_id:destination,size}
                             : {media_id:m.message_id,size};
    if (!a.publish) {
      const saved = ["photo","animation","video","audio","document"].find(k => m[k]);
      const file = saved === "photo" ? m.photo.at(-1) : m[saved];
      await sql("INSERT OR REPLACE INTO media(id,type,file_id,name) VALUES(?,?,?,?)",
        m.message_id,saved,file.file_id,filename).run();
    }
    await sql("UPDATE transfers_v2 SET state='done',receipt=?,touched=? WHERE id=?",
      JSON.stringify(result),Date.now(),id).run();
    await sql("DELETE FROM chunks_v2 WHERE id=?",id).run().catch(() => {});
    return result;
  } catch (err) {
    if (sent) throw new Error("Delivery uncertain. Check Telegram before retrying with a new ID.");
    await sql("UPDATE transfers_v2 SET state='open' WHERE id=?",id).run();
    throw err;
  }
}

const HANDLERS = {
  async check_chat_file(_env, {file}) {
    if (!file?.file_id || !file.download_url) throw new Error("Missing native file reference");
    const url = new URL(file.download_url);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Expected an HTTPS file reference");
    let response;
    try {
      response = await fetch(url, {redirect:"manual",signal:AbortSignal.timeout(30000)});
    } catch {
      throw new Error("File download failed or timed out");
    }
    if (!response.ok || !response.body) throw new Error("File download HTTP " + response.status);
    let bytes = 0;
    const prefix = [];
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 10000000) throw new Error("Image test limited to 10 MB");
      if (prefix.length < 12) prefix.push(...chunk.subarray(0,12-prefix.length));
    }
    const hex = prefix.map(n => n.toString(16).padStart(2,"0")).join("");
    const format = hex.startsWith("89504e470d0a1a0a") ? "PNG" :
      hex.startsWith("ffd8ff") ? "JPEG" :
      /^52494646........57454250/.test(hex) ? "WebP" : "unknown";
    return {bytes,format,published:false};
  },
  ...POSTERS,
  async edit_text(env, a) {
    if (!a.message_id || typeof a.text !== "string" || !a.text.trim())
      throw new Error("message_id and text are required");
    const chat_id = target(env, a.chat_id);
    const link_preview_options = { is_disabled: true };
    try {
      await tg(env, "editMessageText", {
        chat_id,
        message_id: a.message_id,
        text: mdToTelegramHtml(a.text),
        parse_mode: "HTML",
        link_preview_options,
      });
      return { edited: a.message_id };
    } catch (e) {
      if (!PARSE_ERROR.test(String(e.message))) throw e;
      await tg(env, "editMessageText", {
        chat_id,
        message_id: a.message_id,
        text: a.text,
        link_preview_options,
      });
      return { edited: a.message_id, fallback: "plain" };
    }
  },
  async delete_message(env, a) {
    if (!a.message_id) throw new Error("message_id is required");
    await tg(env, "deleteMessage", {
      chat_id: target(env, a.chat_id),
      message_id: a.message_id,
    });
    return { deleted: a.message_id };
  },
  upload_file: uploadFile,
  async list_media(env, a) {
    const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 100);
    const { results } = await env.DB.prepare(
      "SELECT id, type, name FROM media ORDER BY id DESC LIMIT ?"
    ).bind(limit).all();
    return results;
  },
  async schedule_post(env, a) {
    if (!POSTERS[a.tool]) throw new Error("tool must be send_text, send_media or send_album");
    if (!/(Z|[+-]\d\d:\d\d)$/.test(a.time)) {
      throw new Error("time needs a UTC offset, e.g. +03:30");
    }
    const at = Date.parse(a.time);
    if (!(at > Date.now())) throw new Error("time must be a valid future date");
    target(env, a.args?.chat_id);
    const row = await env.DB.prepare(
      "INSERT INTO schedule (run_at, tool, args) VALUES (?, ?, ?) RETURNING id"
    ).bind(at, a.tool, JSON.stringify(a.args)).first();
    return { scheduled_id: row.id };
  },
  async list_scheduled(env) {
    const { results } = await env.DB.prepare("SELECT * FROM schedule ORDER BY run_at").all();
    return results.map((r) => ({ ...r, run_at: new Date(r.run_at).toISOString() }));
  },
  async cancel_scheduled(env, a) {
    const r = await env.DB.prepare("DELETE FROM schedule WHERE id = ?").bind(a.id).run();
    return { cancelled: r.meta.changes };
  },
};

// ---------- MCP ----------
const str = (description) => ({ type: "string", description });
const chat_id = str("Optional channel (@name or -100...). Omit for the default channel.");
const mediaProps = {
  media_id: { type: "integer", description: "id from list_media" },
  url: str("Direct public file URL (instead of media_id)"),
  type: { type: "string", enum: Object.keys(METHODS), description: "Required with url" },
};
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required },
});

const TOOLS = [
  {
    name:"check_chat_file",
    description:"Test a native chat image reference. Read up to 10 MB and report byte count and signature. Never publish or save.",
    annotations:{readOnlyHint:true,openWorldHint:true},
    inputSchema:{type:"object",properties:{
      file:{type:"object",properties:{
        download_url:{type:"string"},file_id:{type:"string"},
        mime_type:{type:"string"},file_name:{type:"string"}
      },required:["download_url","file_id"],additionalProperties:false}
    },required:["file"],additionalProperties:false},
    _meta:{"openai/fileParams":["file"]}
  },
  tool(
    "send_text",
    "Publish a text post. Supports Markdown: ```lang code blocks```, `inline code` and **bold**. Max 4096 chars",
    { text: str("Post text, max 4096 chars"), chat_id },
    ["text"]
  ),
  tool(
    "edit_text",
    "Edit a text post this bot published. Supports the same Markdown as send_text",
    { message_id: { type: "integer" }, text: str("New text, max 4096 chars"), chat_id },
    ["message_id", "text"]
  ),
  tool(
    "delete_message",
    "Delete a message this bot published",
    { message_id: { type: "integer" }, chat_id },
    ["message_id"]
  ),
  tool(
    "send_media",
    "Publish one photo, video or file with optional caption",
    { ...mediaProps, caption: str("Max 1024 chars"), chat_id }
  ),
  tool(
    "send_album",
    "Publish 2-10 items as one album. Documents and audio cannot be mixed with other types",
    {
      items: { type: "array", items: { type: "object", properties: mediaProps } },
      caption: str("Caption"),
      chat_id,
    },
    ["items"]
  ),
  tool(
    "upload_file",
    "Upload a file as base64 text in parts. Set publish=true to post straight to the channel (no bot preview), or omit to save as media_id via private chat.",
    {
      upload_id: str("Any unique id, same for all parts"),
      filename: str("File name with extension"),
      part: { type: "integer", description: "1-based" },
      total_parts: { type: "integer" },
      content: str("Split one base64 string into chunks of up to 524288 characters (use smaller chunks if needed). Max 50000000 decoded bytes, 2048 parts. Repeat identical options on every part. Retry same part and ID after explicit rejection."),
      expected_bytes: { type: "integer", description: "Optional total decoded byte size check" },
      as_video: { type: "boolean", description: "Set true for native MP4 video up to 50 MB. Omit for document." },
      as_photo: { type: "boolean", description: "Send as photo up to 10 MB instead of document" },
      publish: { type: "boolean", description: "If true, publish directly to channel (skips bot preview)" },
      caption: str("Optional caption when publish=true (max 1024 chars)"),
      chat_id,
    },
    ["upload_id", "filename", "part", "total_parts", "content"]
  ),
  tool("list_media", "List files the owner sent to the bot, newest first", { limit: { type: "integer" } }),
  tool(
    "schedule_post",
    "Schedule a post for later",
    {
      time: str("ISO 8601 with offset, e.g. 2027-01-01T09:00:00+03:30"),
      tool: { type: "string", enum: Object.keys(POSTERS) },
      args: { type: "object", description: "Arguments of that tool" },
    },
    ["time", "tool", "args"]
  ),
  tool("list_scheduled", "List pending and failed scheduled posts", {}),
  tool("cancel_scheduled", "Cancel a scheduled post", { id: { type: "integer" } }, ["id"]),
];

async function mcp(env, msg) {
  const ok = (result) => json({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === "initialize") {
    return ok({
      protocolVersion: msg.params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "telegram-publisher", version: "1.6.0" },
    });
  }
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") return ok({ tools: TOOLS });
  if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params || {};
    try {
      if (!Object.hasOwn(HANDLERS, name)) throw new Error("Unknown tool");
      const out = await HANDLERS[name](env, args);
      return ok({ content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (e) {
      return ok({ content: [{ type: "text", text: e.message }], isError: true });
    }
  }
  return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.SECRET) return new Response("SECRET is not set", { status: 500 });

    if (url.pathname === `/setup/${env.SECRET}`) {
      await initDb(env);
      await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.SECRET,
        allowed_updates: ["message"],
      });
      return new Response("Setup OK");
    }
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("x-telegram-bot-api-secret-token") !== env.SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        await onUpdate(env, await request.json());
      } catch (e) {
        console.error(e);
      }
      return new Response("ok");
    }
    if (url.pathname === `/mcp/${env.SECRET}`) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      let msg;
      try {
        msg = await request.json();
      } catch {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
      }
      return mcp(env, msg);
    }
    return new Response("Not found", { status: 404 });
  },

  // Cron Trigger: publish due posts & prune v2 sessions after 24 hours and legacy chunks after 1 hour
  async scheduled(_event, env) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM schedule WHERE run_at <= ? AND error IS NULL ORDER BY run_at LIMIT 10"
    ).bind(Date.now()).all();
    for (const job of results) {
      try {
        await POSTERS[job.tool](env, JSON.parse(job.args));
        await env.DB.prepare("DELETE FROM schedule WHERE id = ?").bind(job.id).run();
      } catch (e) {
        await env.DB.prepare("UPDATE schedule SET error = ? WHERE id = ?")
          .bind(e.message, job.id)
          .run();
      }
    }
    await prepareTransfers(env.DB);
    await env.DB.prepare("DELETE FROM transfers_v2 WHERE touched < ?").bind(Date.now()-TTL).run();
    await ensureUploadsTable(env);
    await env.DB.prepare("DELETE FROM uploads WHERE created_at < ?")
      .bind(Date.now() - 3600_000)
      .run();
  },
};
