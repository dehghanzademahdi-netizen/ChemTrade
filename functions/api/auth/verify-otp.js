const USER_SESSION_TTL_MS=2592000000;
const ADMIN_SESSION_TTL_MS=604800000;
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
function toEnglishDigits(value){return String(value||"").replace(/[۰-۹٠-٩]/g,ch=>{const n=ch.charCodeAt(0);return String(n>=0x06F0&&n<=0x06F9?n-0x06F0:n-0x0660);});}
function normalizePhone(value){const raw=String(value||"").replace(/[\s-]/g,"");if(/^09\d{9}$/.test(raw))return raw;if(/^\+989\d{9}$/.test(raw))return "0"+raw.slice(3);if(/^989\d{9}$/.test(raw))return "0"+raw.slice(2);return null;}
async function sha256(value){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(value)));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");}
function makeToken(){const b=new Uint8Array(32);crypto.getRandomValues(b);return [...b].map(x=>x.toString(16).padStart(2,"0")).join("");}
async function schema(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS otp_codes(phone TEXT NOT NULL,purpose TEXT NOT NULL,code_hash TEXT NOT NULL,sent_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,message_id TEXT,admin_password_verified INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(phone,purpose)").run();
  const columns=await db.prepare("PRAGMA table_info(otp_codes)").all();
  if(!(columns.results||[]).some(column=>column.name==="admin_password_verified"))await db.prepare("ALTER TABLE otp_codes ADD COLUMN admin_password_verified INTEGER NOT NULL DEFAULT 0").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS chemlink_auth_sessions(token_hash TEXT PRIMARY KEY,phone TEXT NOT NULL,purpose TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL)").run();
}
export async function onRequestPost({request,env}){
 try{
  if(!env.DB)return json({ok:false,error:"پایگاه داده سرویس فعال نیست."},503);
  const body=await request.json().catch(()=>({}));const phone=normalizePhone(body.phone);const code=toEnglishDigits(body.code).trim();const purpose=body.purpose==="admin"?"admin":"user";
  if(!phone||!/^[0-9]{6}$/.test(code))return json({ok:false,error:"شماره موبایل یا کد تأیید معتبر نیست."},400);
  if(purpose==="admin" && phone!=="09357236476")return json({ok:false,error:"این شماره مجاز به ورود مدیریت نیست."},403);
  // Read from the primary so a newly issued OTP is immediately visible.
  const db=env.DB.withSession("first-primary");
  await schema(db);
  const row=await db.prepare("SELECT * FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).first();
  if(!row)return json({ok:false,error:"کد تأیید پیدا نشد. دوباره درخواست کد کنید."},404);
  if(Date.now()>Number(row.expires_at)){await db.prepare("DELETE FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).run();return json({ok:false,error:"کد تأیید منقضی شده است."},410);}
  if(purpose==="admin"&&Number(row.admin_password_verified)!==1){await db.prepare("DELETE FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).run();return json({ok:false,error:"برای ورود مدیریت، رمز سرور تأیید نشده است. دوباره اقدام کنید."},403);}
  const attempts=Number(row.attempts||0);
  if(attempts>=5){await db.prepare("DELETE FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).run();return json({ok:false,error:"تعداد تلاش‌ها بیش از حد مجاز است. دوباره کد بگیرید."},429);}
  if(await sha256(code)!==String(row.code_hash)){await db.prepare("UPDATE otp_codes SET attempts=attempts+1 WHERE phone=? AND purpose=?").bind(phone,purpose).run();return json({ok:false,error:"کد تأیید صحیح نیست."},400);}
  await db.prepare("DELETE FROM otp_codes WHERE phone=? AND purpose=?").bind(phone,purpose).run();
  const rawToken=makeToken();const now=Date.now();const expiresAt=now+(purpose==="admin"?ADMIN_SESSION_TTL_MS:USER_SESSION_TTL_MS);
  await db.prepare("DELETE FROM chemlink_auth_sessions WHERE expires_at<=?").bind(now).run();
  await db.prepare("INSERT INTO chemlink_auth_sessions(token_hash,phone,purpose,created_at,expires_at) VALUES(?,?,?,?,?)").bind(await sha256(rawToken),phone,purpose,now,expiresAt).run();
  return json({ok:true,token:rawToken,phone,expiresAt});
 }catch(e){console.error(e);return json({ok:false,error:"خطای داخلی هنگام تأیید کد."},500);}
}