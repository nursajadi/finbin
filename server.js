/**
 * FinBin (دنگ‌حساب) — بک‌اند Express
 * ابزار ساده‌ی ثبت و تسویه‌ی خرج‌های مشترک بین چند نفر.
 *
 * - ذخیره‌سازی: یک فایل JSON (اتمیک + پشتیبان خودکار .bak)
 * - احراز هویت: توکن ادمین از متغیر محیطی ADMIN_TOKEN (هدر x-admin-token)
 * - عملیات عمومی (بدون توکن): مشاهده، ویرایش شخص، ثبت/برداشتن تسویه
 * - عملیات ادمین: افزودن/حذف شخص، ثبت/ویرایش/حذف هزینه
 *
 * متغیرهای محیطی: PORT، ADMIN_TOKEN، DATA_DIR (جزئیات در README.md)
 */
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
// مسیر ذخیره‌ی داده؛ برای Docker/هاست می‌توان آن را روی یک دیسک پایدار تنظیم کرد
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const DATA_FILE = path.join(DATA_DIR, "data.json");
const BAK_FILE = path.join(DATA_DIR, "data.json.bak");

// توکن ادمین هرگز در کد نیست. اگر تنظیم نشده باشد، برای همین اجرا یک توکن تصادفی ساخته می‌شود.
let ADMIN_TOKEN = (process.env.ADMIN_TOKEN || "").trim();
let tokenGenerated = false;
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(12).toString("hex");
  tokenGenerated = true;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// بارگذاری امن داده با جلوگیری از اوررایت تصادفی
function loadData() {
  if (!fs.existsSync(DATA_FILE)) {
    if (fs.existsSync(BAK_FILE)) {
      try {
        const rawBak = fs.readFileSync(BAK_FILE, "utf8");
        return JSON.parse(rawBak);
      } catch (e) {}
    }
    const initial = { people: [], expenses: [], paid: {}, paidNotes: {} };
    saveData(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.people)) parsed.people = [];
    if (!Array.isArray(parsed.expenses)) parsed.expenses = [];
    if (!parsed.paid || typeof parsed.paid !== "object") parsed.paid = {};

    parsed.people = parsed.people.map((p) => {
      if (!p.cardNumber) p.cardNumber = "";
      return p;
    });

    return parsed;
  } catch (err) {
    console.error("خطای بحرانی در خواندن data.json:", err.message);
    const corruptBackup = path.join(DATA_DIR, `data.corrupt-${Date.now()}.json`);
    try { fs.copyFileSync(DATA_FILE, corruptBackup); } catch(e){}
    if (fs.existsSync(BAK_FILE)) {
      console.log("بازیابی از فایل پشتیبان data.json.bak...");
      return JSON.parse(fs.readFileSync(BAK_FILE, "utf8"));
    }
    throw new Error("فایل دیتابیس خراب است و نسخه پشتیبان یافت نشد. جهت جلوگیری از دست رفتن داده، سرور متوقف شد.");
  }
}

// ذخیره‌سازی اتمیک با پشتیبان‌گیری خودکار
function saveData(d) {
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), "utf8");
  if (fs.existsSync(DATA_FILE)) {
    try { fs.copyFileSync(DATA_FILE, BAK_FILE); } catch(e){}
  }
  fs.renameSync(tmp, DATA_FILE);
}

// مهاجرت: کلیدهای دسته‌ای قدیمی «id1+id2|from|to» به کلید تکی هر هزینه
function migratePaid(d) {
  if (!d.paid || typeof d.paid !== "object") d.paid = {};
  let changed = false;
  const out = {};
  Object.keys(d.paid).forEach((k) => {
    const i = k.indexOf("|");
    const head = i > 0 ? k.slice(0, i) : "";
    if (head.includes("+")) {
      const rest = k.slice(i + 1);
      const sid = crypto.randomUUID();
      head.split("+").forEach((id) => { out[id + "|" + rest] = sid; });
      changed = true;
    } else {
      out[k] = d.paid[k];
    }
  });
  d.paid = out;
  return changed;
}

let data = loadData();
// توضیحات تسویه (نگاشت sid → {note, by, at}) جدا از data.paid نگه‌داری می‌شود تا ساختار قبلی دست‌نخورده بماند
if (!data.paidNotes || typeof data.paidNotes !== "object" || Array.isArray(data.paidNotes)) data.paidNotes = {};
if (migratePaid(data)) saveData(data);

// حذف توضیحاتی که دیگر هیچ تسویه‌ای به آن‌ها اشاره نمی‌کند
function pruneNotes() {
  const live = new Set();
  Object.keys(data.paid).forEach((k) => { if (typeof data.paid[k] === "string") live.add(data.paid[k]); });
  Object.keys(data.paidNotes).forEach((sid) => { if (!live.has(sid)) delete data.paidNotes[sid]; });
}
function cleanNote(v) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 200); }
function cleanBy(v) { return String(v == null ? "" : v).trim().slice(0, 60); }

// هزینه‌ای که سهمی از آن تسویه شده، تا برداشتن تیک تسویه قابل ویرایش/حذف نیست
function hasSettledShare(expenseId) {
  const prefix = expenseId + "|";
  return Object.keys(data.paid).some((k) => k.startsWith(prefix));
}
const SETTLED_MSG = "بخشی از این هزینه تسویه شده است؛ ابتدا تیک تسویه‌ی آن را بردارید.";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

// اگر پوشه‌ی public وجود نداشت، index.html کنار server.js هم پذیرفته می‌شود
// (فقط همین یک فایل سرو می‌شود تا data.json و server.js لو نروند)
app.get("/", (req, res, next) => {
  const rootIndex = path.join(__dirname, "index.html");
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  next();
});

function requireAdmin(req, res, next) {
  const token = req.headers["x-admin-token"];
  if (token && safeEqual(token, ADMIN_TOKEN)) {
    return next();
  }
  return res.status(403).json({ error: "عدم دسترسی ادمین" });
}

function sanitizeCard(str) {
  if (!str) return "";
  const persianDigits = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];
  let clean = String(str).replace(/[۰-۹]/g, (w) => persianDigits.indexOf(w));
  return clean.replace(/[^0-9]/g, "");
}

// بررسی اعتبار توکن ادمین (کلاینت به‌جای هارد کد بودن رمز، از این مسیر استفاده می‌کند)
app.get("/api/admin/check", requireAdmin, (req, res) => res.json({ ok: true }));

// اندپوینت دریافت کل وضعیت برنامه (شامل شماره کارت‌ها؛ عمداً برای واریز اعضا عمومی است)
app.get("/api/state", (req, res) => {
  res.json(data);
});

// کلید پرداخت: «<expenseId>|<from>|<to>» برای هر هزینه به‌تنهایی.
// مقدار ذخیره‌شده، شناسه‌ی تسویه (sid) است تا هر تسویه یک رکورد مستقل بماند.
function isValidPaidKey(k) {
  if (typeof k !== "string" || k.length > 300) return false;
  const i = k.indexOf("|");
  if (i < 1) return false;
  const exp = data.expenses.find((e) => e.id === k.slice(0, i));
  if (!exp) return false;
  const rest = k.slice(i + 1);
  return (exp.participants || []).some((n) => n !== exp.payer && rest === n + "|" + exp.payer);
}

// تغییر وضعیت تسویه‌ی یک رکورد (عمومی): همه‌ی کلیدهای رکورد با هم ثبت یا برداشته می‌شوند
app.post("/api/paid/batch", (req, res) => {
  const b = req.body || {};
  const keys = Array.isArray(b.keys) ? b.keys : [];
  if (typeof b.paid !== "boolean" || keys.length === 0 || keys.length > 1000) {
    return res.status(400).json({ error: "درخواست تسویه نامعتبر است" });
  }
  if (!keys.every(isValidPaidKey)) {
    return res.status(400).json({ error: "شناسه تسویه نامعتبر است" });
  }
  if (b.paid) {
    const sid = crypto.randomUUID();
    keys.forEach((k) => { data.paid[k] = sid; });
    const note = cleanNote(b.note);
    const by = cleanBy(b.by);
    if (note || by) data.paidNotes[sid] = { note, by, at: Date.now() };
  } else {
    keys.forEach((k) => { delete data.paid[k]; });
  }
  pruneNotes();
  saveData(data);
  res.json(data);
});

// ویرایش توضیحات یک تسویه‌ی ثبت‌شده (عمومی). تسویه‌ی قدیمی بدون sid به‌صورت خودکار sid می‌گیرد.
app.put("/api/paid/note", (req, res) => {
  const b = req.body || {};
  const keys = Array.isArray(b.keys) ? b.keys : [];
  if (keys.length === 0 || keys.length > 1000 || !keys.every(isValidPaidKey)) {
    return res.status(400).json({ error: "شناسه تسویه نامعتبر است" });
  }
  if (!keys.every((k) => data.paid[k])) {
    return res.status(409).json({ error: "این رکورد دیگر در وضعیت تسویه نیست" });
  }
  const sids = new Set(keys.map((k) => data.paid[k]));
  let sid = sids.size === 1 ? [...sids][0] : null;
  if (typeof sid !== "string") {
    sid = crypto.randomUUID();
    keys.forEach((k) => { data.paid[k] = sid; });
  }
  const prev = data.paidNotes[sid] || {};
  data.paidNotes[sid] = {
    note: cleanNote(b.note),
    by: prev.by || cleanBy(b.by),
    at: prev.at || Date.now(),
    editedAt: Date.now(),
  };
  pruneNotes();
  saveData(data);
  res.json(data);
});

// ویرایش شخص (عمومی برای همه اعضا)
app.put("/api/people/:id", (req, res) => {
  const b = req.body || {};
  const newName = (b.name || "").trim();
  const newCard = sanitizeCard(b.cardNumber || "");

  if (!newName) return res.status(400).json({ error: "نام الزامی است" });

  const person = data.people.find((p) => p.id === req.params.id);
  if (!person) return res.status(404).json({ error: "شخص پیدا نشد" });

  const oldName = person.name;

  if (oldName !== newName) {
    data.expenses.forEach((exp) => {
      if (exp.payer === oldName) exp.payer = newName;
      exp.participants = (exp.participants || []).map((p) => (p === oldName ? newName : p));
    });

    const newPaid = {};
    Object.keys(data.paid).forEach((k) => {
      const parts = k.split("|");
      if (parts.length === 3) {
        const m = parts[0];
        const from = parts[1] === oldName ? newName : parts[1];
        const to = parts[2] === oldName ? newName : parts[2];
        newPaid[`${m}|${from}|${to}`] = data.paid[k];
      } else {
        newPaid[k] = data.paid[k];
      }
    });
    data.paid = newPaid;
  }

  person.name = newName;
  person.cardNumber = newCard;

  saveData(data);
  res.json(data);
});

// افزودن شخص جدید (فقط ادمین)
app.post("/api/people", requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = (b.name || "").trim();
  const cardNumber = sanitizeCard(b.cardNumber || "");

  if (!name) return res.status(400).json({ error: "نام الزامی است" });
  if (data.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    return res.status(400).json({ error: "این نام قبلاً ثبت شده است" });
  }

  data.people.push({
    id: crypto.randomUUID(),
    name,
    cardNumber,
    createdAt: Date.now(),
  });

  saveData(data);
  res.json(data);
});

// حذف شخص (فقط ادمین + بررسی عدم حضور در خرج‌ها)
app.delete("/api/people/:id", requireAdmin, (req, res) => {
  const person = data.people.find((p) => p.id === req.params.id);
  if (!person) return res.status(404).json({ error: "شخص پیدا نشد" });

  const isUsed = data.expenses.some(
    (e) => e.payer === person.name || (Array.isArray(e.participants) && e.participants.includes(person.name))
  );

  if (isUsed) {
    return res.status(400).json({
      error: "این شخص در هزینه‌ها مشارکت دارد و قابل حذف نیست. ابتدا هزینه‌های مرتبط را حذف کنید."
    });
  }

  data.people = data.people.filter((p) => p.id !== req.params.id);
  saveData(data);
  res.json(data);
});

// اعتبارسنجی و نرمال‌سازی منعطف فیلدهای هزینه
function validateExpensePayload(b) {
  const description = (b.description || "").trim();
  const amount = Number(b.amount);
  const payer = (b.payer || "").trim();
  const participants = Array.isArray(b.participants) ? Array.from(new Set(b.participants)) : [];
  
  // نرمال‌سازی تاریخ: تبدیل ارقام فارسی به انگلیسی و اسلش به خط تیره
  let date = String(b.date || "").trim();
  const persianDigits = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];
  date = date.replace(/[۰-۹]/g, (w) => persianDigits.indexOf(w)).replace(/\//g, "-");

  if (!description || description.length > 100) return "عنوان هزینه نامعتبر یا بیش از حد طولانی است";
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 10000000000) return "مبلغ نامعتبر است";
  if (!payer || !data.people.some((p) => p.name === payer)) return "پرداخت‌کننده معتبر نیست";
  if (participants.length === 0 || !participants.every((pt) => data.people.some((p) => p.name === pt))) {
    return "لیست سهامداران نامعتبر است";
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "فرمت تاریخ معتبر نیست (باید YYYY-MM-DD باشد)";

  return { description, amount, payer, participants, date };
}

// ثبت هزینه جدید (فقط ادمین)
app.post("/api/expenses", requireAdmin, (req, res) => {
  const val = validateExpensePayload(req.body);
  if (typeof val === "string") return res.status(400).json({ error: val });

  data.expenses.push({
    id: crypto.randomUUID(),
    description: val.description,
    amount: val.amount,
    payer: val.payer,
    participants: val.participants,
    date: val.date,
    createdAt: Date.now(),
  });
  saveData(data);
  res.json(data);
});

// ویرایش اتمیک هزینه (فقط ادمین)
app.put("/api/expenses/:id", requireAdmin, (req, res) => {
  const expense = data.expenses.find((e) => e.id === req.params.id);
  if (!expense) return res.status(404).json({ error: "هزینه یافت نشد" });
  if (hasSettledShare(expense.id)) return res.status(409).json({ error: SETTLED_MSG });

  const val = validateExpensePayload(req.body);
  if (typeof val === "string") return res.status(400).json({ error: val });

  expense.description = val.description;
  expense.amount = val.amount;
  expense.payer = val.payer;
  expense.participants = val.participants;
  expense.date = val.date;

  saveData(data);
  res.json(data);
});

// حذف هزینه (فقط ادمین)
app.delete("/api/expenses/:id", requireAdmin, (req, res) => {
  if (hasSettledShare(req.params.id)) return res.status(409).json({ error: SETTLED_MSG });
  data.expenses = data.expenses.filter((e) => e.id !== req.params.id);
  saveData(data);
  res.json(data);
});

// هندلر ۴۰۴ اختصاصی برای روت‌های API جهت ممانعت از بازگشت HTML
app.all("/api/*", (req, res) => {
  res.status(404).json({ error: "اندپوینت درخواستی در سرور یافت نشد" });
});

// میدل‌ور سراسری مدیریت خطاهای پیش‌بینی‌نشده
app.use((err, req, res, next) => {
  console.error("Server Error:", err);
  res.status(500).json({ error: "خطای داخلی سرور رخ داد" });
});

app.listen(PORT, () => {
  console.log(`FinBin server listening on port ${PORT}`);
  console.log(`Data file: ${DATA_FILE}`);
  if (tokenGenerated) {
    console.log(`ADMIN_TOKEN تنظیم نشده؛ توکن موقت این اجرا: ${ADMIN_TOKEN}`);
    console.log(`ورود ادمین: http://localhost:${PORT}/?admin=${ADMIN_TOKEN}`);
  }
});