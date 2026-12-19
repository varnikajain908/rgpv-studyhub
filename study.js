// ================== HELPERS ==================
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

// ================== FILE STORAGE (IndexedDB: original papers) ==================
const openDB = () => new Promise((ok, no) => {
  const r = indexedDB.open("studyhub", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("files");
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function fileStore(mode, fn) {
  const db = await openDB();
  return new Promise((ok, no) => {
    const t = db.transaction("files", mode);
    const req = fn(t.objectStore("files"));
    t.oncomplete = () => ok(req?.result);
    t.onerror = () => no(t.error);
  });
}
const filePut = (id, files) => fileStore("readwrite", (s) => s.put(files, id));
const fileGet = (id) => fileStore("readonly", (s) => s.get(id));
const fileDel = (id) => fileStore("readwrite", (s) => s.delete(id));
const fileClear = () => fileStore("readwrite", (s) => s.clear());

// ================== STATE ==================
let papers = load("papers", []);
let curId = load("curId", null);
let mode = "exam";        // exam or learn
let practice = false;     // flashcards practice mode
let cardIdx = 0;
let chat = [];
let editing = false;

const cur = () => papers.find((p) => p.id === curId) || papers[0] || null;
const persist = () => { save("papers", papers); if (cur()) save("curId", cur().id); };

const emptyMsg = `
  <div class="empty">
    <h3>No paper uploaded yet</h3>
    <p>Upload a previous-year question paper and your results will appear here.</p>
    <a href="#upload" class="btn small">Upload a paper</a>
  </div>`;

// ================== MARKDOWN (formats AI text) ==================
function md(text) {
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>");
  const lines = esc(text).split("\n");
  let out = "", list = false, code = false, table = false;
  const close = () => { if (list) { out += "</ul>"; list = false; } if (table) { out += "</table>"; table = false; } };
  for (const l of lines) {
    if (l.trim().startsWith("```")) { close(); out += code ? "</pre>" : "<pre>"; code = !code; continue; }
    if (code) { out += l + "\n"; continue; }
    if (/^\s*\|/.test(l)) {
      if (/^[\s|:-]+$/.test(l)) continue;
      if (!table) { close(); out += "<table>"; table = true; }
      out += "<tr>" + l.trim().replace(/^\||\|$/g, "").split("|").map((c) => "<td>" + inline(c.trim()) + "</td>").join("") + "</tr>";
      continue;
    }
    if (/^\s*[-*] /.test(l)) {
      if (table) close();
      if (!list) { out += "<ul>"; list = true; }
      out += "<li>" + inline(l.replace(/^\s*[-*] /, "")) + "</li>";
      continue;
    }
    close();
    if (/^#{1,4} /.test(l)) out += "<h3>" + inline(l.replace(/^#+ /, "")) + "</h3>";
    else if (l.trim()) out += "<p>" + inline(l) + "</p>";
  }
  close();
  if (code) out += "</pre>";
  return out;
}

// ================== AI (calls our own server: /api/gemini) ==================
async function gemini(contents, { json = false, system } = {}) {
  const body = { contents, generationConfig: json ? { responseMimeType: "application/json" } : {} };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const res = await fetch("/api/gemini", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let j;
  try { j = await res.json(); }
  catch { throw new Error("The server could not process this request. Try a smaller file."); }
  if (!res.ok) throw new Error(j.error?.message || "AI request failed.");
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  if (!text) throw new Error("The AI returned an empty response. Please try again.");
  return text;
}
const parseJson = (t) => JSON.parse(t.replace(/```json|```/g, "").trim());
const ask = (text, opts) => gemini([{ role: "user", parts: [{ text }] }], opts);
const toB64 = (f) => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.split(",")[1]);
  r.onerror = () => no(new Error("Could not read the file."));
  r.readAsDataURL(f);
});

// ================== PAGE SWITCHING ==================
document.body.classList.add("js");
function route() {
  let id = location.hash.slice(1) || "home";
  if (!$(id)) id = "home";
  document.querySelectorAll(".page").forEach((p) => p.classList.toggle("active", p.id === id));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + id));
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);

// ================== DARK / LIGHT MODE ==================
const root = document.documentElement;
const savedTheme = localStorage.getItem("theme");
if (savedTheme) root.dataset.theme = savedTheme;
const isDark = () => (root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches);
const themeLabel = () => ($("themeBtn").textContent = isDark() ? "Light mode" : "Dark mode");
$("themeBtn").onclick = () => {
  const t = isDark() ? "light" : "dark";
  root.dataset.theme = t;
  localStorage.setItem("theme", t);
  themeLabel();
};
themeLabel();

// ================== UPLOAD ==================
function setStatus(msg, error = false) {
  const el = $("status");
  el.hidden = !msg;
  el.textContent = msg;
  el.className = "status" + (error ? " error" : "");
}

$("generateBtn").onclick = async () => {
  const files = [...$("fileInput").files];
  if (!files.length) return setStatus("Please choose a file first.", true);
  const branch = $("branch").value, sem = $("sem").value, subjectIn = $("subject").value.trim();
  $("generateBtn").disabled = true;

  try {
    const parts = [];
    let total = 0;
    for (const f of files) {
      if (!["application/pdf", "image/jpeg", "image/png"].includes(f.type)) throw new Error("Only PDF, JPG and PNG files are allowed.");
      total += f.size;
      if (total > 3 * 1024 * 1024) throw new Error("Total upload must be under 3 MB. Try fewer or smaller files.");
      parts.push({ inline_data: { mime_type: f.type, data: await toB64(f) } });
    }
    parts.push({ text: `This is an RGPV (Rajiv Gandhi Proudyogiki Vishwavidyalaya) question paper. Branch: ${branch}, semester ${sem}${subjectIn ? ", subject: " + subjectIn : ""}.
Extract EVERY question exactly, including sub-parts, with marks if printed (else estimate). Assign each to an RGPV unit (1-5).
Return ONLY JSON: {"subject": string, "questions": [{"n": string, "text": string, "marks": number, "unit": number}]}
Mark unreadable words as [unclear].` });

    setStatus("Reading your paper…");
    const ex = parseJson(await gemini([{ role: "user", parts }], { json: true }));
    if (!ex.questions?.length) throw new Error("No questions were found. Try a clearer photo or PDF.");
    const subj = subjectIn || ex.subject || "Unknown";

    setStatus("Building notes, flashcards and formula sheet. This can take up to a minute…");
    const list = ex.questions.map((q) => `Q${q.n} (${q.marks} marks, unit ${q.unit}): ${q.text}`).join("\n");
    const pack = parseJson(await ask(`RGPV ${branch}, semester ${sem}, subject ${subj}. Using these exam questions and the RGPV syllabus, create a study pack.
Questions:
${list}

Return ONLY JSON:
{"notes": "markdown, unit-wise notes with ## Unit headings, key definitions, short and long answer points",
 "cards": [{"q": string, "a": string, "topic": string}],
 "formulas": [{"topic": string, "items": [string]}],
 "priority": [string]}
Make 15-25 flashcards. Include laws, theorems, shortcuts and programming syntax in formulas where relevant. Be accurate; leave out anything you are unsure of.`, { json: true }));

    const p = {
      id: "p" + Date.now(), title: `${subj} · Sem ${sem}`, branch, sem, subject: subj,
      questions: ex.questions.map((q) => ({ ...q, exam: "", learn: "" })),
      notes: pack.notes || "",
      cards: (pack.cards || []).map((c) => ({ ...c, st: "" })),
      formulas: pack.formulas || [],
      priority: pack.priority || [],
      pyqText: "",
      fileCount: 0,
      fileNames: [],
    };

    // save the original file so it can be viewed later
    try {
      await filePut(p.id, files);
      p.fileCount = files.length;
      p.fileNames = files.map((f) => f.name);
    } catch { /* storage full or blocked: paper is still saved, just without the original */ }

    papers.unshift(p);
    curId = p.id;
    cardIdx = 0;
    chat = [];
    persist();
    renderAll();
    setStatus("");
    $("fileInput").value = "";
    location.hash = "#notes";
  } catch (e) {
    setStatus((e.message || "Something went wrong.") + " Please try again.", true);
  }
  $("generateBtn").disabled = false;
};

// ================== HOME (stats + uploaded papers) ==================
function renderHome() {
  $("statPapers").textContent = papers.length;
  $("statQs").textContent = papers.reduce((a, p) => a + p.questions.length, 0);
  $("statCards").textContent = papers.reduce((a, p) => a + p.cards.filter((c) => c.st === "learned").length, 0);

  $("paperList").innerHTML = papers.length
    ? papers.map((p) => {
        const n = p.fileCount || 0;
        const views = n === 0
          ? `<span class="muted">Original not saved</span>`
          : Array.from({ length: n }, (_, i) =>
              `<button class="btn small ghost" data-view="${esc(p.id)}" data-n="${i}">${n === 1 ? "View paper" : "View file " + (i + 1)}</button>`).join("");
        return `
      <div class="card paper-row">
        <div>
          <b>${esc(p.title)}</b>
          <div class="muted">${esc(p.branch)} · ${p.questions.length} questions · ${new Date(+p.id.slice(1)).toLocaleDateString()}</div>
        </div>
        <div class="row">
          ${views}
          <button class="btn small" data-open="${esc(p.id)}">Open notes</button>
          <button class="btn small ghost" data-del="${esc(p.id)}">Delete</button>
        </div>
      </div>`;
      }).join("")
    : emptyMsg;
}

$("paperList").onclick = async (e) => {
  const open = e.target.closest("[data-open]");
  const del = e.target.closest("[data-del]");
  const view = e.target.closest("[data-view]");

  if (view) {
    try {
      const files = await fileGet(view.dataset.view);
      const f = files?.[+view.dataset.n];
      if (!f) return alert("The original file could not be found in this browser.");
      window.open(URL.createObjectURL(f), "_blank");
    } catch {
      alert("Could not open the original file.");
    }
  }
  if (open) {
    curId = open.dataset.open; cardIdx = 0; chat = [];
    persist(); renderAll();
    location.hash = "#notes";
  }
  if (del) {
    if (!confirm("This paper will be deleted. Continue?")) return;
    const id = del.dataset.del;
    papers = papers.filter((p) => p.id !== id);
    fileDel(id).catch(() => {});
    if (curId === id) curId = papers[0]?.id || null;
    persist(); renderAll();
  }
};

// ================== NOTES ==================
function renderPicker() {
  const sel = $("paperPicker");
  sel.innerHTML = papers.map((p) => `<option value="${esc(p.id)}"${p.id === cur()?.id ? " selected" : ""}>${esc(p.title)}</option>`).join("");
  sel.hidden = !papers.length;
}
$("paperPicker").onchange = (e) => { curId = e.target.value; cardIdx = 0; chat = []; persist(); renderAll(); };

document.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => { mode = b.dataset.mode; renderNotes(); }));

function renderNotes() {
  document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("ghost", b.dataset.mode !== mode));
  const p = cur();
  if (!p) { $("questionList").innerHTML = emptyMsg; $("notesView").innerHTML = ""; return; }
  $("questionList").innerHTML = p.questions.map((q, i) => `
    <details>
      <summary>Q${esc(q.n)} <span class="tag">${esc(q.marks)} marks</span> <span class="tag">Unit ${esc(q.unit)}</span> ${esc(q.text)}</summary>
      <div class="answer">${q[mode] ? md(q[mode]) : `<button class="btn small" data-gen="${i}">Generate ${mode} answer</button>`}</div>
    </details>`).join("");
  $("notesView").innerHTML = md(p.notes);
}

$("questionList").onclick = async (e) => {
  const btn = e.target.closest("[data-gen]");
  if (!btn) return;
  const p = cur(), i = +btn.dataset.gen, q = p.questions[i];
  btn.disabled = true; btn.textContent = "Writing answer…";
  const style = mode === "exam"
    ? `Write a university exam answer worth ${q.marks || 5} marks: introduction/definition, structured points, a labelled diagram or flowchart inside a code block where useful, a comparison table or advantages/disadvantages where relevant, and a conclusion. Length must match the marks.`
    : `Teach this from the basics in simple language: intuition, step-by-step explanation, a real-world example, key points in bullets and a short summary.`;
  try {
    q[mode] = await ask(`RGPV ${p.branch}, semester ${p.sem}, subject ${p.subject}.\nQuestion: ${q.text}\n${style}\nUse markdown. Be accurate; if the question is unclear, say so.`);
    persist();
    renderNotes();
    document.querySelectorAll("#questionList details")[i].open = true;
  } catch (err) {
    btn.disabled = false; btn.textContent = "Failed: " + err.message + " (click to retry)";
  }
};

$("editNotes").onclick = () => {
  const p = cur(); if (!p) return;
  if (editing) { p.notes = $("notesEdit").value; persist(); }
  else $("notesEdit").value = p.notes;
  editing = !editing;
  $("notesEdit").hidden = !editing;
  $("notesView").hidden = editing;
  $("editNotes").textContent = editing ? "Save notes" : "Edit notes";
  renderNotes();
};

$("downloadNotes").onclick = () => {
  const p = cur(); if (!p) return;
  const f = p.formulas.map((x) => `\n${x.topic}\n${(x.items || []).map((i) => " - " + i).join("\n")}`).join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>${esc(p.title)}</title><body style="font:16px/1.6 sans-serif;max-width:760px;margin:30px auto"><h1>${esc(p.title)}</h1><pre style="white-space:pre-wrap;font:inherit">${esc(p.notes)}\n\nFormulas${esc(f)}</pre>`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  a.download = p.title.replace(/[^\w]+/g, "-") + "-notes.html";
  a.click();
};

// ================== FLASHCARDS ==================
function cardList() {
  const p = cur();
  return p ? p.cards.map((c, idx) => ({ ...c, idx })).filter((c) => !practice || c.st !== "learned") : [];
}
function renderCards() {
  const p = cur(), list = cardList();
  $("flipCard").classList.remove("on");
  if (!p) {
    $("cardTopic").textContent = "";
    $("cardFront").textContent = "Upload a paper to get flashcards.";
    $("cardBack").textContent = "";
    $("learnedCount").textContent = "";
    $("progressBar").style.width = "0";
    return;
  }
  const learned = p.cards.filter((c) => c.st === "learned").length;
  $("learnedCount").textContent = `${learned} of ${p.cards.length} learned`;
  $("progressBar").style.width = (p.cards.length ? (learned / p.cards.length) * 100 : 0) + "%";
  $("practiceBtn").classList.toggle("ghost", !practice);
  $("practiceBtn").textContent = practice ? "Practice: unlearned only" : "Practice mode";
  const c = list[cardIdx % Math.max(list.length, 1)];
  $("cardTopic").textContent = c ? c.topic : "";
  $("cardFront").textContent = c ? c.q : "All cards learned. Turn off practice mode to review them.";
  $("cardBack").textContent = c ? c.a : "";
}
const flip = () => $("flipCard").classList.toggle("on");
$("flipCard").onclick = flip;
$("flipCard").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } };
$("nextCard").onclick = () => { cardIdx++; renderCards(); };
$("prevCard").onclick = () => { cardIdx = Math.max(0, cardIdx - 1); renderCards(); };
$("practiceBtn").onclick = () => { practice = !practice; cardIdx = 0; renderCards(); };
function mark(st) {
  const p = cur(), list = cardList(), c = list[cardIdx % Math.max(list.length, 1)];
  if (!p || !c) return;
  p.cards[c.idx].st = st;
  persist();
  cardIdx++;
  renderAll();
}
$("learnedBtn").onclick = () => mark("learned");
$("reviseBtn").onclick = () => mark("revise");

// ================== FORMULAS ==================
function renderFormulas() {
  const p = cur();
  if (!p) { $("formulaList").innerHTML = emptyMsg; return; }
  $("formulaList").innerHTML = p.formulas.length
    ? p.formulas.map((f) => `<div class="card"><h2>${esc(f.topic)}</h2><ul>${(f.items || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`).join("")
    : `<div class="card">No formulas were found in this paper.</div>`;
}

// ================== PYQ ANALYSIS ==================
const sameSubject = () => {
  const p = cur();
  return p ? papers.filter((x) => x.subject.trim().toLowerCase() === p.subject.trim().toLowerCase()) : [];
};

function renderPyq() {
  const p = cur();
  if (!p) {
    $("unitBars").innerHTML = emptyMsg;
    $("priorityList").innerHTML = "";
    $("pyqInfo").textContent = "";
    $("analyseBtn").hidden = true;
    $("pyqResult").innerHTML = "";
    return;
  }

  const freq = {};
  p.questions.forEach((q) => (freq[q.unit] = (freq[q.unit] || 0) + 1));
  const max = Math.max(...Object.values(freq), 1);
  $("unitBars").innerHTML = Object.keys(freq).sort().map((u) =>
    `<div class="bar-row"><span>Unit ${esc(u)}</span><div class="bar"><i style="width:${(freq[u] / max) * 100}%"></i></div><b>${freq[u]}</b></div>`).join("");
  $("priorityList").innerHTML = p.priority.map((x) => `<li>${esc(x)}</li>`).join("") || "<li>Not available.</li>";

  const same = sameSubject();
  $("pyqInfo").textContent = same.length < 2
    ? `Upload at least one more paper of ${p.subject} to find repeated questions.`
    : `${same.length} papers of ${p.subject} will be compared.`;
  $("analyseBtn").hidden = same.length < 2;
  $("analyseBtn").textContent = p.pyqText ? "Analyse again" : "Analyse papers";
  $("pyqResult").innerHTML = p.pyqText ? md(p.pyqText) : "";
}

$("analyseBtn").onclick = async () => {
  const p = cur(), same = sameSubject();
  if (!p || same.length < 2) return;
  const btn = $("analyseBtn");
  btn.disabled = true;
  btn.textContent = "Analysing…";

  const body = same.map((x) => `${x.title}:\n` + x.questions.map((q) => `- ${q.text}`).join("\n")).join("\n\n");
  try {
    p.pyqText = await ask(`Subject: ${p.subject} (RGPV ${p.branch}). Previous-year papers:

${body}

Reply in markdown with exactly these three sections:
## Repeated questions
Questions that appear in more than one paper (quote each one and name the papers it appears in). Treat questions with the same meaning but different wording as repeats.
## Most frequently asked topics
Topics ordered by how often they appear, with a count.
## Priority revision list
A numbered list of what to revise first, most important first.
Only use the questions given above. If nothing repeats, say so.`);
    persist();
  } catch (e) {
    $("pyqResult").innerHTML = `<p class="status error">${esc(e.message)}</p>`;
    btn.disabled = false;
    btn.textContent = "Analyse papers";
    return;
  }
  btn.disabled = false;
  renderPyq();
};

// ================== ASK AI ==================
function renderChat() {
  $("chatBox").innerHTML = chat.length
    ? chat.map((m) => `<div class="msg ${m.role === "user" ? "user" : "ai"}">${m.role === "user" ? esc(m.text) : md(m.text)}</div>`).join("")
    : `<p class="muted">Ask a doubt about any topic from your paper. You'll get a simple explanation with examples.</p>`;
}
$("chatForm").onsubmit = async (e) => {
  e.preventDefault();
  const t = $("chatInput").value.trim();
  if (!t) return;
  $("chatInput").value = "";
  chat.push({ role: "user", text: t });
  renderChat();
  const p = cur();
  try {
    const system = `You are a patient tutor for RGPV (Madhya Pradesh) engineering students. Explain in simple, beginner-friendly language with examples. Use markdown.` +
      (p ? ` Student's paper (subject ${p.subject}):\n${p.questions.map((q) => q.text).join("\n").slice(0, 4000)}\nNotes:\n${p.notes.slice(0, 4000)}` : "");
    const contents = chat.map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.text }] }));
    chat.push({ role: "ai", text: await gemini(contents, { system }) });
  } catch (err) {
    chat.push({ role: "ai", text: "Could not get an answer: " + err.message });
  }
  renderChat();
};

// ================== PROFILE ==================
function renderProfile() {
  $("profileInfo").innerHTML = `
    <p>${papers.length} saved papers (saved in this browser).</p>
    <p class="row"><button class="btn small ghost" id="clearAll">Delete all data</button></p>`;
  $("clearAll").onclick = () => {
    if (!confirm("All papers, notes and uploaded files will be deleted. Continue?")) return;
    papers = []; curId = null; chat = [];
    localStorage.removeItem("papers"); localStorage.removeItem("curId");
    fileClear().catch(() => {});
    renderAll();
  };
}

// ================== START ==================
function renderAll() {
  renderHome(); renderPicker(); renderNotes(); renderCards();
  renderFormulas(); renderPyq(); renderChat(); renderProfile();
}
renderAll();
route();