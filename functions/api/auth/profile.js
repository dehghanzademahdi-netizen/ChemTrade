import { firebaseFetch } from "../../_lib/firebase.js";
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
async function sha256(value){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(value)));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");}
async function firebase(env,path,method="GET",body=null){
  const response=await firebaseFetch(env,"/"+path+".json",{method,headers:{"content-type":"application/json"},body:body===null?undefined:JSON.stringify(body),cache:"no-store"});
  if(!response.ok)throw new Error("Firebase mirror failed (HTTP "+response.status+").");
  return response.json();
}
async function mirrorProfile(env,p){
  if(!p)return;
  const item={phone:p.phone,type:p.role==="supplier"?"Supplier":"Consumer",role:p.role,name:p.full_name,fullName:p.full_name,company:p.company_name,companyName:p.company_name,city:p.city,businessType:p.business_type,neededMaterials:p.needed_materials||"",address:p.address||"",landline:p.landline||"",updatedAt:p.updated_at,createdAt:p.created_at};
  const key=encodeURIComponent(String(p.phone).replace(/\D/g,""));
  const old=await firebase(env,"chemlink/usersByPhone/"+key).catch(()=>null);
  const merged={...(old&&typeof old==="object"?old:{}),...item};
  await firebase(env,"chemlink/usersByPhone/"+key,"PUT",merged);
  const users=await firebase(env,"chemlink/users").catch(()=>[]);
  const arr=Array.isArray(users)?users:[];
  const index=arr.findIndex(x=>x&&String(x.phone||"").replace(/\D/g,"")===key);
  if(index>=0)arr[index]={...arr[index],...merged};else arr.push(merged);
  await firebase(env,"chemlink/users","PUT",arr);
}
function digits(value){return String(value||"").replace(/[^0-9]/g,"");}
function canonicalPhone(value){
 let p=digits(value);
 if(p.startsWith("0098"))p=p.slice(2);
 if(p.startsWith("98")&&p.length===12)p="0"+p.slice(2);
 if(p.length===10&&p.startsWith("9"))p="0"+p;
 return p;
}
async function importFirebaseProfile(env,db,phone){
  const target=canonicalPhone(phone);
  const keys=[target,target.replace(/^0/,"98"),target.replace(/^0/,""),"98"+target.replace(/^0/,"")];
  let old=null;
  for(const key of [...new Set(keys)]){
    const value=await firebase(env,"chemlink/usersByPhone/"+encodeURIComponent(key)).catch(()=>null);
    if(value&&typeof value==="object"&&canonicalPhone(value.phone||key)===target){old=value;break;}
  }
  if(!old){
    // Legacy app versions may have stored usersByPhone under a different key format.
    const byPhone=await firebase(env,"chemlink/usersByPhone").catch(()=>null);
    if(byPhone&&typeof byPhone==="object"&&!Array.isArray(byPhone)){
      old=Object.entries(byPhone).map(([key,value])=>value&&typeof value==="object"?{_legacyKey:key,...value}:null)
        .find(x=>x&&canonicalPhone(x.phone||x.mobile||x.phoneNumber||x._legacyKey)===target)||null;
    }
  }
  if(!old){
    const users=await firebase(env,"chemlink/users").catch(()=>[]);
    const arr=Array.isArray(users)?users:(users&&typeof users==="object"?Object.values(users):[]);
    old=arr.find(x=>x&&canonicalPhone(x.phone||x.mobile||x.phoneNumber||x.mobileNumber)===target)||null;
  }
  if(!old)return null;
  const fullName=String(old.fullName||old.full_name||old.name||old.fullname||old.userName||old.username||"").trim();
  const companyName=String(old.companyName||old.company_name||old.company||old.organization||old.businessName||old.company_name_fa||old.companyTitle||"").trim();
  const rawRole=String(old.role||old.type||old.accountType||old.userType||"").toLowerCase();
  const role=(rawRole.includes("supplier")||rawRole.includes("تامین")||rawRole.includes("تأمین")||rawRole.includes("فروش")||rawRole.includes("seller"))?"supplier":"buyer";
  const city=String(old.city||old.location||old.province||old.shahr||"").trim();
  const businessType=String(old.businessType||old.business_type||old.activity||old.field||"فعالیت بازرگانی").trim();
  if(fullName.length<2||companyName.length<2)return null;
  const now=Date.now();
  await db.prepare("INSERT INTO user_profiles(phone,full_name,company_name,role,city,business_type,needed_materials,address,landline,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET full_name=excluded.full_name,company_name=excluded.company_name,role=excluded.role,city=excluded.city,business_type=excluded.business_type,needed_materials=excluded.needed_materials,address=excluded.address,landline=excluded.landline,updated_at=excluded.updated_at")
   .bind(phone,fullName,companyName,role,city,businessType,String(old.neededMaterials||old.needed_materials||old.materials||""),String(old.address||""),String(old.landline||old.telephone||""),Number(old.createdAt||old.created_at||now),now).run();
  return db.prepare("SELECT phone,full_name,company_name,role,city,business_type,needed_materials,address,landline,created_at,updated_at FROM user_profiles WHERE phone=?").bind(phone).first();
}
function complete(p){return Boolean(p&&p.full_name&&p.company_name&&["buyer","supplier"].includes(p.role));}
async function ensureProfileSchema(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS user_profiles(phone TEXT PRIMARY KEY,full_name TEXT NOT NULL,company_name TEXT NOT NULL,role TEXT NOT NULL,city TEXT NOT NULL,business_type TEXT NOT NULL,needed_materials TEXT NOT NULL DEFAULT '',address TEXT NOT NULL DEFAULT '',landline TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)").run();
  const info=await db.prepare("PRAGMA table_info(user_profiles)").all();
  const cols=new Set((info.results||[]).map(x=>x.name));
  if(!cols.has("address"))await db.prepare("ALTER TABLE user_profiles ADD COLUMN address TEXT NOT NULL DEFAULT ''").run();
  if(!cols.has("landline"))await db.prepare("ALTER TABLE user_profiles ADD COLUMN landline TEXT NOT NULL DEFAULT ''").run();
}
async function getSession(request,env){
  const auth=request.headers.get("authorization")||"";
  const token=auth.startsWith("Bearer ")?auth.slice(7):"";
  if(!token||!env.DB)return null;
  const db=env.DB.withSession("first-primary");
  const row=await db.prepare("SELECT phone,purpose,expires_at FROM sessions WHERE token_hash=?").bind(await sha256(token)).first();
  if(!row||Date.now()>Number(row.expires_at))return null;
  return {db,phone:row.phone,purpose:row.purpose};
}
function publicProfile(p){return p?{phone:p.phone,fullName:p.full_name,companyName:p.company_name,role:p.role,city:p.city,businessType:p.business_type,neededMaterials:p.needed_materials||"",address:p.address||"",landline:p.landline||"",createdAt:p.created_at,updatedAt:p.updated_at}:null;}
export async function onRequestGet({request,env}){
  try{
    const session=await getSession(request,env);
    if(!session)return json({ok:false,error:"نشست ورود معتبر نیست. دوباره وارد شوید."},401);
    if(session.purpose!=="user")return json({ok:false,error:"این نشست برای حساب کاربری نیست."},403);
    await ensureProfileSchema(session.db);
    let p=await session.db.prepare("SELECT phone,full_name,company_name,role,city,business_type,needed_materials,address,landline,created_at,updated_at FROM user_profiles WHERE phone=?").bind(session.phone).first();
    if(!complete(p))p=await importFirebaseProfile(env,session.db,session.phone)||p;
    if(complete(p))await mirrorProfile(env,p).catch(e=>console.error("Firebase profile mirror",e));
    return json({ok:true,registered:complete(p),profile:publicProfile(p)});
  }catch(e){console.error(e);return json({ok:false,error:"دریافت اطلاعات حساب انجام نشد."},500);}
}
export async function onRequestPost({request,env}){
  try{
    const session=await getSession(request,env);
    if(!session)return json({ok:false,error:"نشست ورود معتبر نیست. دوباره وارد شوید."},401);
    if(session.purpose!=="user")return json({ok:false,error:"این نشست برای حساب کاربری نیست."},403);
    const body=await request.json().catch(()=>({}));
    const fullName=String(body.fullName||"").trim().slice(0,120);
    const companyName=String(body.companyName||"").trim().slice(0,180);
    const role=String(body.role||"");
    const city=String(body.city||"").trim().slice(0,100);
    const businessType=String(body.businessType||"").trim().slice(0,160);
    const neededMaterials=String(body.neededMaterials||"").trim().slice(0,1000);
    const address=String(body.address||"").trim().slice(0,400);
    const landline=String(body.landline||"").trim().slice(0,30);
    if(fullName.length<2||companyName.length<2||!["buyer","supplier"].includes(role)||city.length<2||businessType.length<2)
      return json({ok:false,error:"نام و نام خانوادگی، نام شرکت، نوع حساب، شهر و زمینه فعالیت را کامل کنید."},400);
    const db=session.db,now=Date.now();
    await ensureProfileSchema(db);
    await db.prepare("INSERT INTO user_profiles(phone,full_name,company_name,role,city,business_type,needed_materials,address,landline,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET full_name=excluded.full_name,company_name=excluded.company_name,role=excluded.role,city=excluded.city,business_type=excluded.business_type,needed_materials=excluded.needed_materials,address=excluded.address,landline=excluded.landline,updated_at=excluded.updated_at")
      .bind(session.phone,fullName,companyName,role,city,businessType,neededMaterials,address,landline,now,now).run();
    const p=await db.prepare("SELECT phone,full_name,company_name,role,city,business_type,needed_materials,address,landline,created_at,updated_at FROM user_profiles WHERE phone=?").bind(session.phone).first();
    await mirrorProfile(p).catch(e=>console.error("Firebase profile mirror",e));
    return json({ok:true,registered:true,profile:publicProfile(p)});
  }catch(e){console.error(e);return json({ok:false,error:"ذخیره اطلاعات ثبت‌نام انجام نشد."},500);}
}
