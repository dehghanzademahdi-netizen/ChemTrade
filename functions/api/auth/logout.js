function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
async function sha256(value){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(value)));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");}
export async function onRequestPost({request,env}){
 try{
  if(!env.DB)return json({ok:false,error:"پایگاه داده سرویس فعال نیست."},503);
  const auth=request.headers.get("authorization")||"";
  const token=auth.startsWith("Bearer ")?auth.slice(7).trim():"";
  if(!token)return json({ok:true,revoked:false});
  const db=env.DB.withSession("first-primary");
  const result=await db.prepare("DELETE FROM chemlink_auth_sessions WHERE token_hash=?").bind(await sha256(token)).run();
  return json({ok:true,revoked:Number(result.meta?.changes||0)>0});
 }catch(e){console.error("session logout",e);return json({ok:false,error:"خروج از نشست انجام نشد."},500);}
}