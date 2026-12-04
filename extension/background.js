// Claude Bridge: long-poll verso il server locale. Legge la posta e prepara bozze: non invia mai.
const DEFAULTS = { port: 8765, token: "" };
const MAX_BODY_DEFAULT = 8000;
const MAX_ATTACHMENT_DEFAULT = 50 * 1024 * 1024;

async function cfg() {
  return browser.storage.local.get(DEFAULTS);
}

// ---------- helper ----------
async function allFolders() {
  const out = [];
  const accounts = await browser.accounts.list();
  for (const acc of accounts) {
    let roots = acc.folders;
    if (!roots && acc.rootFolder) {
      try { roots = await browser.folders.getSubFolders(acc.rootFolder, true); } catch (e) { roots = []; }
    }
    const walk = (list) => {
      for (const f of list || []) {
        out.push({ ref: `${f.accountId}|${f.path}`, account: acc.name, accountId: f.accountId, path: f.path, name: f.name, type: f.type || null, folder: f });
        if (f.subFolders) walk(f.subFolders);
      }
    };
    walk(roots);
  }
  return out;
}

async function resolveFolder(ref) {
  const all = await allFolders();
  const hit = all.find((f) => f.ref === ref) ||
    all.find((f) => f.path === ref) ||
    all.find((f) => f.type && f.type === ref);
  if (!hit) throw new Error("Cartella non trovata: " + ref);
  return hit.folder;
}

function folderQuery(folder) {
  return folder.id ? { folderId: folder.id } : { folder };
}

function brief(m) {
  return {
    id: m.id,
    date: m.date ? new Date(m.date).toISOString() : null,
    from: m.author,
    to: m.recipients,
    cc: m.ccList,
    subject: m.subject,
    read: m.read,
    flagged: m.flagged,
    folder: m.folder ? `${m.folder.accountId}|${m.folder.path}` : null,
  };
}

async function collect(listPromise, limit) {
  let page = await listPromise;
  const msgs = page.messages.slice();
  while (page.id && msgs.length < limit) {
    page = await browser.messages.continueList(page.id);
    if (!page.messages.length) break;
    msgs.push(...page.messages);
  }
  return msgs.slice(0, limit);
}

function stripHtml(h) {
  return h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}

function extractBody(part) {
  let plain = "", html = "";
  (function walk(p) {
    if (p.body && !p.name) {
      if (/^text\/plain/i.test(p.contentType)) plain += p.body + "\n";
      else if (/^text\/html/i.test(p.contentType)) html += p.body + "\n";
    }
    (p.parts || []).forEach(walk);
  })(part);
  return plain.trim() || stripHtml(html);
}


async function identityByEmail(email) {
  for (const a of await browser.accounts.list()) {
    for (const i of a.identities || []) if (i.email.toLowerCase() === email.toLowerCase()) return i.id;
  }
  throw new Error("Identita' non trovata: " + email);
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Testo -> frammento HTML. Se contiene gia' tag HTML lo usa (solo il contenuto di <body>, se c'e').
function toHtml(text) {
  if (/<(p|br|div|b|i|u|a|ul|ol|li|table|span|strong|em|h[1-6]|img|body|html)\b[^>]*>/i.test(text)) {
    const m = text.match(/<body[^>]*>([\s\S]*?)(<\/body>|$)/i);
    return m ? m[1] : text;
  }
  return esc(text).replace(/\r?\n/g, "<br>");
}

const QUOTED = ".moz-forward-container, blockquote[type=cite]";
const ownSignature = (doc) => [...doc.querySelectorAll(".moz-signature")].find((e) => !e.closest(QUOTED));

function parseHtml(html) {
  return new DOMParser().parseFromString(html || "", "text/html");
}

// Mette il testo in cima al corpo e garantisce la presenza della firma dell'identita'.
// Il corpo NON va mai passato a beginNew/beginReply: Thunderbird sostituirebbe tutto, firma compresa.
async function writeBody(tab, text) {
  let d = await browser.compose.getComposeDetails(tab.id);
  const identity = d.identityId ? await browser.identities.get(d.identityId) : null;
  const sig = ((identity && identity.signature) || "").trim();
  let signature = sig ? "presente" : "l'identita' non ha una firma configurata in Thunderbird";

  if (d.isPlainText) {
    let body = (text ? text + "\n\n" : "") + (d.plainTextBody || "");
    if (sig && !/^-- ?$/m.test(d.plainTextBody || "")) {
      const plain = identity.signatureIsPlainText ? sig : stripHtml(sig);
      body = (text ? text + "\n\n" : "") + "-- \n" + plain + "\n\n" + (d.plainTextBody || "");
      signature = "aggiunta dal bridge";
    }
    await browser.compose.setComposeDetails(tab.id, { plainTextBody: body });
  } else {
    const doc = parseHtml(d.body);
    if (text) {
      const block = doc.createElement("div");
      block.innerHTML = toHtml(text) + "<br>";
      doc.body.insertBefore(block, doc.body.firstChild);
    }
    if (sig && !ownSignature(doc)) {
      const box = doc.createElement("div");
      box.className = "moz-signature";
      if (identity.signatureIsPlainText) box.innerHTML = "-- <br>" + esc(sig).replace(/\r?\n/g, "<br>");
      else box.innerHTML = parseHtml(sig).body.innerHTML;
      // prima della citazione / del messaggio inoltrato, altrimenti in fondo
      let quote = doc.querySelector(".moz-cite-prefix, " + QUOTED);
      while (quote && quote.parentNode !== doc.body) quote = quote.parentNode;
      doc.body.insertBefore(box, quote);
      signature = "aggiunta dal bridge";
    }
    const doctype = doc.doctype ? "<!DOCTYPE html>" : "";
    await browser.compose.setComposeDetails(tab.id, { body: doctype + doc.documentElement.outerHTML, deliveryFormat: "both" });
  }

  // verifica rileggendo la finestra
  d = await browser.compose.getComposeDetails(tab.id);
  if (sig) {
    const ok = d.isPlainText ? /^-- ?$/m.test(d.plainTextBody || "") : Boolean(ownSignature(parseHtml(d.body)));
    if (!ok) signature = "ATTENZIONE: firma NON trovata nella finestra, controllare a mano";
  }
  return { format: d.isPlainText ? "testo semplice" : "HTML", from: identity ? identity.email : null, signature };
}

// files: [{name, type, data(base64)}], preparati dal server.
async function addFiles(tab, files) {
  for (const f of files || []) {
    const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
    const file = new File([bytes], f.name, { type: f.type || "application/octet-stream" });
    await browser.compose.addAttachment(tab.id, { file, name: f.name });
  }
  return (await browser.compose.listAttachments(tab.id)).map((a) => ({ name: a.name, size: a.size }));
}

async function fillCompose(tab, { text, attachments, saveOnly }) {
  try {
    const check = await writeBody(tab, text);
    check.attachments = await addFiles(tab, attachments);
    return { ...(await finishCompose(tab, saveOnly)), ...check };
  } catch (e) {
    throw new Error("Finestra di scrittura aperta ma incompleta (controllarla o chiuderla): " + ((e && e.message) || e));
  }
}

async function composeDetails({ html, from }) {
  const d = { isPlainText: !html };
  if (from) d.identityId = await identityByEmail(from);
  return d;
}

async function finishCompose(tab, saveOnly) {
  if (!saveOnly) return { status: "finestra di scrittura aperta in Thunderbird, da rileggere e inviare a mano" };
  // saveMessage puo' ritornare prima che il salvataggio sia finito: se si chiude subito la
  // finestra, Thunderbird la salva una seconda volta (bozza doppia). Si aspetta onAfterSave.
  const saved = new Promise((resolve) => {
    const onSaved = (t) => {
      if (t.id !== tab.id) return;
      browser.compose.onAfterSave.removeListener(onSaved);
      resolve();
    };
    browser.compose.onAfterSave.addListener(onSaved);
    setTimeout(() => { browser.compose.onAfterSave.removeListener(onSaved); resolve(); }, 15000);
  });
  await browser.compose.saveMessage(tab.id, { mode: "draft" });
  await saved;
  await new Promise((r) => setTimeout(r, 1000));
  try { await browser.windows.remove(tab.windowId); } catch (e) {}
  return { status: "bozza salvata nella cartella Bozze" };
}

// ---------- comandi ----------
const handlers = {
  async status() {
    const v = await browser.runtime.getBrowserInfo();
    const accs = await browser.accounts.list();
    return { app: v.name, version: v.version, accounts: accs.length, bridge: browser.runtime.getManifest().version };
  },

  async list_accounts() {
    return (await browser.accounts.list()).map((a) => ({ id: a.id, name: a.name, type: a.type }));
  },

  async list_folders() {
    return (await allFolders()).map(({ folder, ...rest }) => rest);
  },

  async list_messages({ folder, limit = 25, unreadOnly = false }) {
    const f = await resolveFolder(folder);
    const q = { ...folderQuery(f) };
    if (unreadOnly) q.unread = true;
    const msgs = await collect(browser.messages.query(q), limit);
    msgs.sort((a, b) => b.date - a.date);
    return msgs.map(brief);
  },

  async search({ query, from, to, subject, folder, fromDate, toDate, unreadOnly, flagged, hasAttachment, limit = 25 }) {
    const q = {};
    if (query) q.fullText = query;
    if (from) q.author = from;
    if (to) q.recipients = to;
    if (subject) q.subject = subject;
    if (fromDate) q.fromDate = new Date(fromDate);
    if (toDate) q.toDate = new Date(toDate);
    if (unreadOnly) q.unread = true;
    if (flagged) q.flagged = true;
    if (hasAttachment) q.attachment = true;
    if (folder) Object.assign(q, folderQuery(await resolveFolder(folder)));
    const msgs = await collect(browser.messages.query(q), limit);
    msgs.sort((a, b) => b.date - a.date);
    return msgs.map(brief);
  },

  async get_message({ id, maxChars = MAX_BODY_DEFAULT }) {
    const header = await browser.messages.get(id);
    const full = await browser.messages.getFull(id);
    let body = extractBody(full);
    const truncated = body.length > maxChars;
    if (truncated) body = body.slice(0, maxChars);
    let attachments = [];
    try {
      attachments = (await browser.messages.listAttachments(id)).map((a) => ({ name: a.name, type: a.contentType, size: a.size }));
    } catch (e) {}
    return { ...brief(header), attachments, truncated, body };
  },

  // Restituisce il contenuto (base64) degli allegati: il server li salva su disco.
  async get_attachments({ id, names, maxSize = MAX_ATTACHMENT_DEFAULT }) {
    const all = await browser.messages.listAttachments(id);
    const wanted = names && names.length
      ? all.filter((a) => names.some((n) => a.name.toLowerCase().includes(String(n).toLowerCase())))
      : all;
    const files = [];
    const skipped = [];
    for (const a of wanted) {
      if (a.size > maxSize) { skipped.push({ name: a.name, size: a.size, reason: "supera maxSize" }); continue; }
      const file = await browser.messages.getAttachmentFile(id, a.partName);
      files.push({ name: a.name, type: a.contentType, size: file.size, data: await fileToBase64(file) });
    }
    return { files, skipped, total: all.length };
  },

  // ---------- scrittura (mai invio diretto) ----------
  async list_identities() {
    const out = [];
    for (const a of await browser.accounts.list()) {
      for (const i of a.identities || []) out.push({ identityId: i.id, email: i.email, name: i.name, account: a.name });
    }
    return out;
  },

  async list_tags() {
    return browser.messages.tags.list();
  },

  // Apre una finestra di scrittura precompilata (o salva solo la bozza). NON invia.
  async create_draft({ to, cc, bcc, subject, body = "", html = true, from, attachments, saveOnly = false }) {
    const d = { ...(await composeDetails({ html, from })), subject: subject || "" };
    if (to) d.to = to;
    if (cc) d.cc = cc;
    if (bcc) d.bcc = bcc;
    const tab = await browser.compose.beginNew(d);
    return fillCompose(tab, { text: body, attachments, saveOnly });
  },

  async create_reply({ id, text, replyAll = false, html = true, from, attachments, saveOnly = false }) {
    const tab = await browser.compose.beginReply(id, replyAll ? "replyToAll" : "replyToSender", await composeDetails({ html, from }));
    return fillCompose(tab, { text, attachments, saveOnly });
  },

  async create_forward({ id, to, text = "", html = true, from, attachments, saveOnly = false }) {
    const d = await composeDetails({ html, from });
    if (to) d.to = to;
    const tab = await browser.compose.beginForward(id, "forwardInline", d);
    return fillCompose(tab, { text, attachments, saveOnly });
  },

  // Scarica la posta nuova da tutti gli account (come "Scarica tutti i messaggi").
  async fetch_new_mail({ waitSeconds = 90 }) {
    return browser.bridgeMail.getNewMail(Math.min(Math.max(waitSeconds, 5), 150));
  },

  async update_messages({ ids, read, flagged, junk, addTags, removeTags }) {
    const done = [];
    for (const id of ids) {
      const upd = {};
      if (read !== undefined) upd.read = read;
      if (flagged !== undefined) upd.flagged = flagged;
      if (junk !== undefined) upd.junk = junk;
      if (addTags || removeTags) {
        const cur = new Set((await browser.messages.get(id)).tags || []);
        (addTags || []).forEach((t) => cur.add(t));
        (removeTags || []).forEach((t) => cur.delete(t));
        upd.tags = [...cur];
      }
      await browser.messages.update(id, upd);
      done.push(id);
    }
    return { updated: done };
  },

  async move_messages({ ids, folder, copy = false }) {
    const f = await resolveFolder(folder);
    const dest = f.id ? f.id : f;
    if (copy) await browser.messages.copy(ids, dest); else await browser.messages.move(ids, dest);
    return { [copy ? "copied" : "moved"]: ids, to: folder };
  },

  // Solo verso il Cestino (nessuna cancellazione permanente).
  async trash_messages({ ids }) {
    await browser.messages.delete(ids);
    return { trashed: ids };
  },
};

// ---------- esecuzione comandi ----------
const COMMAND_TIMEOUT_MS = 35000;
// comandi lenti: il server li aspetta piu' a lungo (vedi 'timeout' in server.py)
const SLOW_COMMANDS_MS = { fetch_new_mail: 170000, get_attachments: 110000, create_draft: 110000, create_reply: 110000, create_forward: 110000 };

async function runCommand(cmd, base, headers) {
  let payload;
  try {
    const h = handlers[cmd.method];
    if (!h) throw new Error("Metodo sconosciuto: " + cmd.method);
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error("Thunderbird troppo lento: operazione interrotta")), SLOW_COMMANDS_MS[cmd.method] || COMMAND_TIMEOUT_MS);
    });
    try {
      payload = { id: cmd.id, ok: true, result: await Promise.race([h(cmd.params || {}), timeout]) };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    payload = { id: cmd.id, ok: false, error: String((e && e.message) || e) };
  }
  try {
    await fetch(`${base}/result`, { method: "POST", headers, body: JSON.stringify(payload) });
  } catch (e) { /* il server scadra' da solo */ }
}

// ---------- loop di polling ----------
async function loop() {
  let backoff = 1000;
  for (;;) {
    const { port, token } = await cfg();
    const base = `http://127.0.0.1:${port}`;
    const headers = { "X-Bridge-Token": token, "Content-Type": "application/json" };
    try {
      const r = await fetch(`${base}/poll`, { headers });
      if (r.status === 401) throw new Error("token non valido (aprire le opzioni dell'estensione)");
      if (r.status === 204 || !r.ok) { backoff = 1000; continue; }
      backoff = 1000;
      const cmd = await r.json();
      // Il comando gira in parallelo e con un tempo massimo: se una chiamata a Thunderbird
      // si blocca (es. ricerca su cartelle enormi) il polling non deve fermarsi, altrimenti
      // il server vede l'estensione come "non collegata".
      runCommand(cmd, base, headers);
    } catch (e) {
      await new Promise((res) => setTimeout(res, backoff));
      backoff = Math.min(backoff * 2, 15000);
    }
  }
}

loop();
