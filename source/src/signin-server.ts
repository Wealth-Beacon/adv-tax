import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { IrisError, type Iris } from "./iris.ts";
import type { StoredToken } from "./token-store.ts";

const PHONE = /^[6-9]\d{9}$/; // ten digits; +91 is fixed
const OTP = /^\d{6}$/;

export interface SignInDeps {
  iris: Iris;
  deviceName: string;
  idleMs: number;
  onSignedIn: (token: StoredToken) => Promise<void>;
}

export interface SignInSession {
  url: string;
  close: () => void;
  done: Promise<"signed-in" | "closed">;
}

/**
 * The OTP page. It listens on 127.0.0.1 only, under a random path, and checks the Host and Origin headers, so a
 * page on another site can't drive it. It closes itself after a sign-in or after sitting idle.
 */
export async function startSignIn(deps: SignInDeps): Promise<SignInSession> {
  const secret = randomBytes(16).toString("hex");
  const base = `/s/${secret}`;
  let port = 0;
  let idle: NodeJS.Timeout;
  let finish: (r: "signed-in" | "closed") => void = () => {};
  const done = new Promise<"signed-in" | "closed">((resolve) => (finish = resolve));

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => reply(res, 500, { message: "Something went wrong. Try again." }));
  });

  let closed = false;
  const close = (why: "signed-in" | "closed" = "closed") => {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    server.close();
    server.closeAllConnections();
    finish(why);
  };
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => close("closed"), deps.idleMs);
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    touch();
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 403, { message: "Not allowed." });
    if (req.method === "GET" && path === base) {
      res.writeHead(302, { Location: `${base}/`, "Cache-Control": "no-store" });
      res.end();
      return;
    }
    if (req.method === "GET" && path === `${base}/`) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
      res.end(PAGE);
      return;
    }
    if (req.method !== "POST" || (path !== `${base}/send` && path !== `${base}/verify`)) {
      return reply(res, 404, { message: "Not found." });
    }
    const origin = req.headers.origin;
    if ((origin && origin !== `http://127.0.0.1:${port}`) || !String(req.headers["content-type"]).startsWith("application/json")) {
      return reply(res, 403, { message: "Not allowed." });
    }
    const body = (await readJson(req)) as { phone?: unknown; otp?: unknown } | null;
    const phone = typeof body?.phone === "string" ? body.phone.replace(/\s+/g, "") : "";
    if (!PHONE.test(phone)) return reply(res, 400, { message: "Enter your ten-digit mobile number.", retry: true });
    try {
      if (path.endsWith("/send")) {
        await deps.iris.sendOtp(phone);
        return reply(res, 200, { ok: true });
      }
      const otp = typeof body?.otp === "string" ? body.otp.trim() : "";
      if (!OTP.test(otp)) return reply(res, 400, { message: "Enter the six-digit code.", retry: true });
      const v = await deps.iris.verifyOtp(phone, otp, deps.deviceName);
      try {
        await deps.onSignedIn({ jwt: v.jwt, expiresAt: v.expiresAt, customerStatus: v.customerStatus });
      } catch (e) {
        // The code was accepted but the token can't be kept (the data folder is missing or read-only, e.g. a
        // WB_DATA_DIR that points at another user's home). Say so, rather than the generic message.
        const code = (e as NodeJS.ErrnoException)?.code;
        console.error(`sign-in: could not save the token${code ? ` (${code})` : ""}`, e);
        return reply(res, 500, {
          message: "You are signed in to Wealth Beacon, but this Mac could not save the sign-in. Check that the data folder (WB_DATA_DIR) can be written, then request a new code.",
          retry: true,
          resend: true, // the code was already used, so the page offers a new one at once
        });
      }
      reply(res, 200, { ok: true });
      setTimeout(() => close("signed-in"), 500);
    } catch (e) {
      if (e instanceof IrisError) return reply(res, e.status || 400, { message: e.message, retry: e.retry });
      throw e;
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;
  touch();
  return { url: `http://127.0.0.1:${port}${base}/`, close: () => close("closed"), done };
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4096) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

const PAGE = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light"><meta name="robots" content="noindex">
<title>Sign in to Wealth Beacon</title>
<style>
:root{color-scheme:light;--bg:#eeeef3;--ink:#2b2b30;--mute:#6b6b74;--line:#d9d9e1;--field:#fff;--accent:#7b2fbe;--btn:#1f1f22;--btn-off:#adadb3;--ok:#1e9a4b;--bad:#b3261e}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--ink);font:16px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.page{max-width:30rem;min-height:100vh;min-height:100dvh;margin:0 auto;padding:1rem 1rem calc(1rem + env(safe-area-inset-bottom));display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:.65rem;padding:.15rem 0 0}
.pill{display:inline-flex;align-items:center;gap:.4rem;border:1px solid #6cc489;background:#f3fbf6;border-radius:999px;padding:.12rem .6rem;font-size:.72rem;color:#26412f}
.pill i{width:.45rem;height:.45rem;border-radius:50%;background:var(--ok);display:inline-block}
main{flex:1;padding-top:2.25rem}
h1{font-size:1.5rem;line-height:1.25;font-weight:300;margin:0 0 .6rem;letter-spacing:-.01em}
h1 b{font-weight:700}
.sub{margin:0 0 1.1rem;color:var(--ink);font-size:.98rem}
.sub .num{font-weight:500;color:#1f1f22}
.link{color:var(--accent);font-weight:500;background:none;border:0;padding:0;font:inherit;cursor:pointer}
.phone{display:flex;align-items:center;background:var(--field);border:1px solid #e2d6f3;border-radius:10px;overflow:hidden}
.phone:focus-within{border-color:var(--accent)}
.cc{display:flex;align-items:center;gap:.5rem;padding:.8rem .8rem;border-right:1px solid var(--line);font-size:1.02rem}
.phone input{flex:1;min-width:0;border:0;outline:0;background:transparent;padding:.8rem .8rem;font:inherit;font-size:1.02rem;color:var(--ink)}
.phone input::placeholder{color:#9a9aa4}
.otp{display:grid;grid-template-columns:repeat(6,1fr);gap:.55rem;margin-top:.2rem}
.otp input{width:100%;height:3.6rem;text-align:center;font:inherit;font-size:1.35rem;border:1px solid var(--line);border-radius:10px;background:#f3f3f7;color:var(--ink);outline:0;padding:0}
.otp input:focus{border-color:var(--accent);background:var(--field)}
.otp input::placeholder{color:#9a9aa4}
.resend{margin:.6rem 0 0;text-align:right;font-size:.9rem;color:var(--mute)}
.resend b{color:var(--accent)}
.err{color:var(--bad);margin:.8rem 0 0;min-height:1.3rem;font-size:.92rem}
ul{padding-left:1.15rem;margin:.4rem 0 .8rem}li{margin:.3rem 0}
.mute{color:var(--mute);font-size:.88rem}
.warn{background:#fff7e6;border:1px solid #f0d28a;border-radius:10px;padding:.65rem .8rem;font-size:.9rem;margin:.8rem 0}
.foot{padding-top:1rem;text-align:center}
.legal{font-size:.7rem;color:#45454c;margin:0 0 .5rem}
.legal a{color:inherit}
.btn{display:block;width:100%;border:0;border-radius:10px;padding:.95rem 1rem;font:inherit;font-size:1.02rem;font-weight:600;background:var(--btn);color:#fff;cursor:pointer}
.btn:disabled{background:var(--btn-off);color:#4a4a50;cursor:default}
.btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--line);margin-top:.6rem;font-weight:500}
.safe{display:flex;align-items:center;justify-content:center;gap:.4rem;margin-top:.6rem;font-size:.78rem;color:#45454c}
.safe svg{flex:none}
[hidden]{display:none!important}
</style></head><body><div class="page">
<header>
<svg width="80" height="21.5" viewBox="0 0 67 18" role="img" aria-label="Otto" fill="none">
  <path fill-rule="evenodd" clip-rule="evenodd" d="M7.983.007a.694.694 0 01.783.588l.086.593h.001l.879.05.868.145a.56.56 0 00.662-.305l.053-.114a.707.707 0 01.933-.35l.738.332c.359.162.518.585.353.943a.71.71 0 00.237.876l.17.12.657.58a.65.65 0 00.83.114l.048-.03a.716.716 0 01.984.215l.435.669c.213.33.117.77-.214.98a.707.707 0 00-.273.87l.048.113.243.837.005.027a.72.72 0 00.708.597.72.72 0 01.72.72l-.002.77a.718.718 0 01-.718.718.718.718 0 00-.707.596l-.006.032-.243.838-.046.11a.7.7 0 00.273.863c.33.208.426.644.216.972l-.43.67a.716.716 0 01-.984.218l-.034-.021a.669.669 0 00-.853.118l-.656.58-.208.147a.653.653 0 00-.217.808.652.652 0 01-.321.868l-.838.382a.659.659 0 01-.87-.322l-.039-.082a.553.553 0 00-.654-.299l-.868.146-.293.016a.713.713 0 00-.666.61.713.713 0 01-.806.604l-.815-.115a.697.697 0 01-.592-.79l.03-.205a.459.459 0 00-.329-.507l-.813-.334-.77-.422a.096.096 0 00-.127.016l-.352.404a.689.689 0 01-.967.07l-.636-.545a.693.693 0 01-.07-.981l.195-.225a.357.357 0 00-.004-.474L2.21 13.1l-.426-.764a.175.175 0 00-.21-.1l-.447.13a.696.696 0 01-.862-.47l-.235-.792a.694.694 0 01.47-.864l.368-.107a.266.266 0 00.187-.3l-.049-.87.05-.87a.269.269 0 00-.191-.303L.5 7.684a.693.693 0 01-.47-.864l.234-.788a.695.695 0 01.86-.468l.444.128a.178.178 0 00.214-.102l.426-.764.508-.71a.356.356 0 00.003-.473l-.196-.224a.691.691 0 01.068-.98l.634-.546a.696.696 0 01.978.068l.354.404c.03.035.082.041.12.015l.77-.422.813-.333a.457.457 0 00.326-.504l-.03-.207A.697.697 0 017.15.125l.834-.118zm1.096 4.829a4.244 4.244 0 100 8.488 4.244 4.244 0 000-8.488z" fill="#262626"/>
  <path d="M58.322.662c1.251 0 2.396.206 3.435.618a8.267 8.267 0 012.747 1.74 7.725 7.725 0 011.832 2.634c.443.993.665 2.077.665 3.252 0 1.19-.222 2.298-.665 3.32a7.966 7.966 0 01-1.832 2.657 8.574 8.574 0 01-2.747 1.763c-1.039.412-2.184.618-3.435.618-1.237 0-2.382-.206-3.435-.618a8.848 8.848 0 01-2.771-1.763 8.438 8.438 0 01-1.832-2.656c-.428-1.023-.641-2.130-.641-3.321 0-1.176.213-2.267.64-3.275a7.914 7.914 0 011.833-2.61 8.526 8.526 0 012.770-1.740C55.940.867 57.086.661 58.323.661zm.045 3.504c-.595 0-1.167.122-1.717.366a4.170 4.170 0 00-1.420 1.008c-.397.427-.71.931-.939 1.511a4.955 4.955 0 00-.343 1.878c0 .672.114 1.305.343 1.900.23.58.55 1.092.962 1.535.412.427.886.763 1.420 1.007a4.030 4.030 0 001.694.367c.596 0 1.153-.122 1.672-.367.534-.244 1-.58 1.397-1.007.397-.443.702-.954.916-1.534a5.249 5.249 0 00.343-1.901c0-.687-.114-1.313-.343-1.878a4.458 4.458 0 00-.916-1.511 3.946 3.946 0 00-1.397-1.008 3.877 3.877 0 00-1.672-.366z" fill="#262626"/>
  <path d="M19.201.914h13.763v3.39h-4.809v12.663h-4.19V4.303H19.2V.914z" fill="#262626"/>
  <path d="M34.273.914h13.762v3.39h-4.809v12.663h-4.19V4.303h-4.764V.914z" fill="#262626"/>
</svg>
<span class="pill"><i></i>SEBI-registered RIA</span>
</header>
<main>
<section id="s-phone">
<h1>Sign in to <b>Advance Tax</b></h1>
<p class="sub">Use the mobile number of your Otto account. We will send a 6 - digit code. No spam, ever.</p>
<div class="phone"><span class="cc"><span aria-hidden="true">&#127470;&#127475;</span>+91</span>
<input id="phone" type="tel" autocomplete="tel-national" inputmode="numeric" maxlength="20" placeholder="Enter your mobile number" aria-label="Mobile number"></div>
</section>
<section id="s-otp" hidden>
<h1>Let's get you in <b>securely</b></h1>
<p class="sub">Enter the 6 digit OTP sent to your number<br><span class="num" id="shown"></span> <button class="link" id="edit" type="button">Edit</button></p>
<div class="otp" id="boxes">
<input inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="-" aria-label="Digit 1">
<input inputmode="numeric" maxlength="1" placeholder="-" aria-label="Digit 2">
<input inputmode="numeric" maxlength="1" placeholder="-" aria-label="Digit 3">
<input inputmode="numeric" maxlength="1" placeholder="-" aria-label="Digit 4">
<input inputmode="numeric" maxlength="1" placeholder="-" aria-label="Digit 5">
<input inputmode="numeric" maxlength="1" placeholder="-" aria-label="Digit 6">
</div>
<p class="resend" id="resend"></p>
</section>
<section id="s-done" hidden>
<h1>You're <b>signed in</b></h1>
<p class="sub">You can close this tab and go back to Claude.</p>
</section>
<p class="err" id="err" role="alert"></p>
</main>
<div class="foot">
<div id="f-phone">
<p class="legal">By continuing you agree to our <a href="https://www.otto.money/terms-of-services" target="_blank" rel="noopener noreferrer">Terms of Service</a> &amp; <a href="https://www.otto.money/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a></p>
<button class="btn" id="send" disabled>Continue</button>
<p class="safe"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#1e9a4b" stroke-width="2.4" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>SEBI-registered Advisor (RIA: INA000020749)</p>
</div>
<div id="f-otp" hidden>
<button class="btn" id="verify" disabled>Validate OTP</button>
<p class="safe"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#1e9a4b" stroke-width="2.4" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>Safe, Secure &amp; Private</p>
</div>
</div>
</div>
<script>
(function(){
var $=function(i){return document.getElementById(i)};
var steps=["phone","otp"];
function err(m){$("err").textContent=m||""}
function show(s){steps.forEach(function(n){$("s-"+n).hidden=(n!==s);$("f-"+n).hidden=(n!==s)});err("")}
function post(path,body,btn){
  err("");if(btn)btn.disabled=true;
  return fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
   .then(function(r){return r.json().catch(function(){return {}}).then(function(j){return {ok:r.ok,status:r.status,j:j}})})
   .catch(function(){err("Network problem. Try again.");return null});
}
var phone=$("phone"),sendBtn=$("send");
function digits(){var d=phone.value.replace(/\D/g,"");if(d.length>10&&d.indexOf("91")===0)d=d.slice(2);if(d.length>10&&d[0]==="0")d=d.slice(1);return d.slice(0,10)}
function phoneOK(){return /^[6-9][0-9]{9}$/.test(digits())}
phone.addEventListener("input",function(){var d=digits();phone.value=d.length>5?d.slice(0,5)+" "+d.slice(5):d;sendBtn.disabled=!phoneOK()});
phone.addEventListener("keydown",function(e){if(e.key==="Enter"&&phoneOK())sendCode(sendBtn)});
var boxes=Array.prototype.slice.call($("boxes").children),verifyBtn=$("verify");
function code(){return boxes.map(function(b){return b.value}).join("")}
function refresh(){verifyBtn.disabled=!/^[0-9]{6}$/.test(code())}
boxes.forEach(function(b,i){
  b.addEventListener("input",function(){
    var d=b.value.replace(/\D/g,"");
    if(d.length>1){for(var k=0;k<6;k++)boxes[k].value=d[k]||"";boxes[Math.min(d.length,5)].focus();refresh();return}
    b.value=d;if(d&&i<5)boxes[i+1].focus();refresh();
  });
  b.addEventListener("focus",function(){b.select()});
  b.addEventListener("paste",function(e){
    var t=((e.clipboardData&&e.clipboardData.getData("text"))||"").replace(/\D/g,"");
    if(t.length<2)return;
    e.preventDefault();
    for(var k=0;k<6;k++)boxes[k].value=t[k]||"";
    boxes[Math.min(t.length,5)].focus();refresh();
  });
  b.addEventListener("keydown",function(e){
    if(e.key==="Backspace"){
      if(b.value){b.value="";refresh();e.preventDefault()}
      else if(i>0){boxes[i-1].value="";boxes[i-1].focus();refresh();e.preventDefault()}
    }
    if(e.key==="Enter"&&!verifyBtn.disabled)verifyBtn.click();
  });
});
var timer=null;
function showResend(){clearInterval(timer);$("resend").innerHTML='<button class="link" id="again" type="button">Resend code</button>';$("again").onclick=function(){sendCode($("again"))}}
function countdown(){
  var left=60,el=$("resend");clearInterval(timer);
  function tick(){
    if(left>0){el.innerHTML="Resend in <b>"+left+"s</b>";left--}
    else showResend();
  }
  tick();timer=setInterval(tick,1000);
}
var sending=false,sentTo="";
function sendCode(btn){
  if(sending)return;
  sending=true;phone.readOnly=true;
  var d=$("s-otp").hidden?digits():sentTo; // a resend goes to the number the code was sent to, not the hidden field
  post("send",{phone:d},btn).then(function(r){
    sending=false;phone.readOnly=false;
    if(btn)btn.disabled=!phoneOK();
    if(!r)return;
    if(r.ok){
      sentTo=d;$("shown").textContent="+91 "+d.slice(0,5)+" "+d.slice(5);
      show("otp");boxes.forEach(function(b){b.value=""});refresh();boxes[0].focus();countdown();
    }else{err((r.j&&r.j.message)||"We couldn't send a code to that number.")}
  });
}
sendBtn.onclick=function(){sendCode(sendBtn)};
$("edit").onclick=function(){clearInterval(timer);sentTo="";show("phone");phone.focus()};
verifyBtn.onclick=function(){
  post("verify",{phone:sentTo,otp:code()},verifyBtn).then(function(r){
    refresh();
    if(!r)return;
    if(r.ok){clearInterval(timer);$("s-otp").hidden=true;$("f-otp").hidden=true;$("s-done").hidden=false;err("")}
    else{err((r.j&&r.j.message)||"Something went wrong. Try again.");if(r.j&&r.j.resend)showResend()}
  });
};
phone.focus();
})();
</script></body></html>`;
