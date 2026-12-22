const SMS_IR_TEMPLATE_ID = 167254;
const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const PHONE_DAILY_LIMIT = 10;
const IP_DAILY_LIMIT = 120;
const ADMIN_PASSWORD_SHA256 = "5817ae4948371f9b6b7d94615c0704e6a13ba5a773938351ebd832d0fcdbdf2f";

function json(data, status=200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {"content-type":"application/json; charset=utf-8","cache-control":"no-store"}
  });
}
function toEnglishDigits(value) {
  return String(value || "").replace(/[۰-۹٠-٩]/g, ch => { const n=ch.charCodeAt(0); return String(n>=0x06F0&&n<=0x06F9?n-0x06F0:n-0x0660); });
}
function normalizePhone(value) {
  const raw = toEnglishDigits(value).replace(/[\s-]/g, "");
  if (/^09\d{9}$/.test(raw)) return raw;
  if (/^\+989\d{9}$/.test(raw)) return "0" + raw.slice(3);
  if (/^989\d{9}$/.test(raw)) return "0" + raw.slice(2);
  return null;
}
function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,"0")).join("");
}
async function sha256(value) {
  const data = new TextEncoder().encode(String(value));
  return bytesToHex(await crypto.subtle.digest("SHA-256", data));
}
function code() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(100000 + (bytes[0] % 900000));
}
async function verifyAdminPassword(password, env) {
  let account;
  try { account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || ""); } catch { return false; }
  if (!account?.private_key) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(account.private_key), {name:"HMAC",hash:"SHA-256"}, false, ["verify","sign"]);
  const expected = await crypto.subtle.sign("HMAC", key, encoder.encode(ADMIN_PASSWORD_SHA256));
  const candidate = await sha256(toEnglishDigits(password).trim());
  return crypto.subtle.verify("HMAC", key, expected, encoder.encode(candidate));
}
async function ensureSchema(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS otp_codes (phone TEXT NOT NULL,purpose TEXT NOT NULL,code_hash TEXT NOT NULL,sent_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,message_id TEXT,admin_password_verified INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(phone,purpose))").run();
  const otpColumns = await db.prepare("PRAGMA table_info(otp_codes)").all();
  if (!(otpColumns.results || []).some(column => column.name === "admin_password_verified")) {
    await db.prepare("ALTER TABLE otp_codes ADD COLUMN admin_password_verified INTEGER NOT NULL DEFAULT 0").run();
  }
  await db.prepare("CREATE TABLE IF NOT EXISTS otp_send_limits (scope TEXT NOT NULL,bucket_key TEXT NOT NULL,bucket TEXT NOT NULL,count INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,bucket_key,bucket))").run();
}
async function reserveLimit(db, scope, key, bucket, limit) {
  const row = await db.prepare(`INSERT INTO otp_send_limits(scope,bucket_key,bucket,count)
    VALUES(?,?,?,1)
    ON CONFLICT(scope,bucket_key,bucket) DO UPDATE SET count=count+1
    WHERE count < ?
    RETURNING count`).bind(scope,key,bucket,limit).first();
  return Boolean(row);
}
async function releaseLimit(db, scope, key, bucket) {
  await db.prepare("UPDATE otp_send_limits SET count=MAX(0,count-1) WHERE scope=? AND bucket_key=? AND bucket=?")
    .bind(scope,key,bucket).run();
}
export async function onRequestPost({request, env}) {
  try {
    if (!env.DB) return json({ok:false,error:"اتصال پایگاه داده ورود پیامکی (DB) در Worker فعال نیست."},503);
    if (!env.SMS_IR_API_KEY) return json({ok:false,error:"کلید SMS_IR_API_KEY در محیط Production همین Worker در دسترس نیست."},503);
    const body = await request.json().catch(()=>({}));
    const phone = normalizePhone(body.phone);
    const purpose = body.purpose === "admin" ? "admin" : "user";
    if (!phone) return json({ok:false,error:"شماره موبایل معتبر نیست."},400);
    if (purpose === "admin" && phone !== "09357236476") return json({ok:false,error:"این شماره مجاز به ورود مدیریت نیست."},403);
    const db = env.DB.withSession("first-primary");
    await ensureSchema(db);
    const now = Date.now();
    if (purpose === "admin") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipKey = await sha256(ip);
      const hour = new Date(now).toISOString().slice(0,13);
      const attempts = await db.prepare("SELECT count FROM otp_send_limits WHERE scope=? AND bucket_key=? AND bucket=?").bind("admin_password",ipKey,hour).first();
      if (Number(attempts?.count || 0) >= 10) {
        return json({ok:false,error:"تعداد تلاش ناموفق برای ورود مدیریت از این اتصال زیاد است. یک ساعت دیگر دوباره تلاش کنید."},429);
      }
      if (!await verifyAdminPassword(body.adminPassword,env)) {
        if (!await reserveLimit(db,"admin_password",ipKey,hour,10)) {
          return json({ok:false,error:"تعداد تلاش ناموفق برای ورود مدیریت از این اتصال زیاد است. یک ساعت دیگر دوباره تلاش کنید."},429);
        }
        return json({ok:false,error:"رمز مدیریت صحیح نیست."},403);
      }
    }
    const old = await db.prepare("SELECT sent_at FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).first();
    if (old?.sent_at && now - Number(old.sent_at) < RESEND_COOLDOWN_MS) {
      const wait = Math.ceil((RESEND_COOLDOWN_MS-(now-Number(old.sent_at)))/1000);
      return json({ok:false,error:`لطفاً ${wait} ثانیه دیگر دوباره درخواست کنید.`},429);
    }

    // Generous daily safeguards: normal customers retain ample room for retries.
    // Cloudflare's edge IP header is used; only its hash is stored in D1.
    const day = new Date(now).toISOString().slice(0,10);
    const phoneKey = await sha256(phone);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const ipKey = await sha256(ip);
    if (!await reserveLimit(db,"phone",phoneKey,day,PHONE_DAILY_LIMIT)) {
      return json({ok:false,error:"سقف درخواست کد برای این شماره در امروز تکمیل شده است. لطفاً فردا دوباره تلاش کنید."},429);
    }
    if (!await reserveLimit(db,"ip",ipKey,day,IP_DAILY_LIMIT)) {
      await releaseLimit(db,"phone",phoneKey,day);
      return json({ok:false,error:"تعداد درخواست‌های پیامکی از این اتصال امروز بیش از حد مجاز است. کمی بعد دوباره تلاش کنید."},429);
    }

    const otp = code();
    let response, result;
    try {
      response = await fetch("https://api.sms.ir/v1/send/verify", {
        method:"POST",
        headers:{"Content-Type":"application/json","Accept":"application/json","x-api-key":env.SMS_IR_API_KEY},
        body:JSON.stringify({Mobile:phone,TemplateId:SMS_IR_TEMPLATE_ID,Parameters:[{name:"Code",value:otp}]})
      });
      result = await response.json().catch(()=>null);
    } catch (error) {
      await Promise.all([
        releaseLimit(db,"phone",phoneKey,day),
        releaseLimit(db,"ip",ipKey,day)
      ]);
      throw error;
    }
    const messageId = result?.data?.messageId ?? result?.data?.MessageId ?? result?.messageId ?? result?.MessageId ?? null;
    if (!response.ok || !result || Number(result.status)!==1 || messageId==null || String(messageId).trim()==="") {
      await Promise.all([
        releaseLimit(db,"phone",phoneKey,day),
        releaseLimit(db,"ip",ipKey,day)
      ]);
      console.error("SMS.ir rejected or did not confirm OTP", {
        httpStatus:response.status,
        status:result?.status ?? result?.Status ?? null,
        message:result?.message ?? result?.Message ?? null,
        hasMessageId:messageId!=null
      });
      const providerMessage=String(result?.message ?? result?.Message ?? "").trim().slice(0,180);
      return json({ok:false,error:providerMessage?("سامانه پیامکی ارسال را تأیید نکرد: "+providerMessage):"سامانه پیامکی شناسه ارسال برنگرداند؛ کد را ارسال‌شده فرض نکردیم. لطفاً کمی بعد دوباره تلاش کنید."},502);
    }
    await db.prepare(`INSERT INTO otp_codes(phone,purpose,code_hash,sent_at,expires_at,attempts,message_id,admin_password_verified)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(phone,purpose) DO UPDATE SET code_hash=excluded.code_hash,sent_at=excluded.sent_at,expires_at=excluded.expires_at,attempts=0,message_id=excluded.message_id,admin_password_verified=excluded.admin_password_verified`)
      .bind(phone,purpose,await sha256(otp),now,now+OTP_TTL_MS,0,String(messageId),purpose==="admin"?1:0).run();
    return json({ok:true,message:"درخواست ارسال در SMS.ir ثبت شد.",messageId:String(messageId)});
  } catch (e) {
    console.error(e);
    return json({ok:false,error:"خطای داخلی سرویس پیامکی."},500);
  }
}
