/**
 * Public pages of a hosted clausroom: pricing, terms, privacy, refunds, and the
 * page Paddle's checkout opens on. Served as plain HTML so that they work
 * without scripts. Mounted only when a seller is configured (env.ts).
 */
import { Router, type Response } from 'express';
import type { SiteConfig } from './env.js';
import { FREE_PEOPLE, PAID_PEOPLE, PAID_ROOMS } from './plans.js';

/** Change this with the text of the terms or the privacy policy. */
const UPDATED = 'January 1, 2027';

/** Extra sources the /pay page needs for Paddle's checkout and its Retain widget. */
const PAY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://cdn.paddle.com https://sandbox-cdn.paddle.com https://public.profitwell.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com",
  "img-src 'self' data: https://*.paddle.com https://*.profitwell.com",
  "connect-src 'self' https://*.paddle.com https://*.profitwell.com https://*.profitwell-events.com",
  'frame-src https://*.paddle.com',
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const esc = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

const megabytes = (bytes: number) =>
  bytes >= 1e9 ? `${Math.round(bytes / 2 ** 30)} GB` : `${Math.round(bytes / 2 ** 20)} MB`;

/** Questions and answers of the home page's sample room. Keep in step with routes/demo.ts. */
const SAMPLE = [
  [
    'When does my website go live?',
    'Next Friday, if your wedding cake photos arrive by Tuesday. Everything else is on track.',
  ],
  [
    'What is still left to do?',
    'Three things: switch payments from test to live, connect your domain, and check every page on a phone one last time.',
  ],
  [
    'Can I change the opening hours myself?',
    'Yes. Sign in to your site, open Settings, and change the hours there. They update right away, and you do not need Maya for it.',
  ],
] as const;

export interface SiteLimits {
  freeRooms: number;
  freeStorage: number;
  paidStorage: number;
  payments: boolean;
  /** The sample room also answers visitors' own questions. */
  demo: boolean;
}

export function siteRoutes(site: SiteConfig, limits: SiteLimits): Router {
  const seller = esc(site.seller);
  const mail = `<a href="mailto:${esc(site.email)}">${esc(site.email)}</a>`;
  const price = esc(site.price);
  const freeRooms = limits.freeRooms === 1 ? 'One room' : `${limits.freeRooms} rooms`;

  const page = (title: string, body: string, { deep = false, head = '' } = {}) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="Send your client a link. Your coding agent answers their questions about the project, and you check the answers first.">
<link rel="icon" type="image/png" href="/favicon.png">
<script src="/theme.js"></script>
<link rel="stylesheet" href="/fonts.css">
<link rel="stylesheet" href="/site.css">
${head}</head>
<body>
<header class="bar${deep ? ' deep' : ''}">
<a class="wordmark" href="/"><img src="/claus.png" width="30" height="30" alt="">clausroom</a>
<nav><a href="/pricing">Pricing</a> <a href="/app">Sign in</a></nav>
</header>
${body}
<footer class="foot">
<span>&copy; ${new Date().getFullYear()} ${seller}</span>
<a href="/pricing">Pricing</a>
<a href="/terms">Terms</a>
<a href="/privacy">Privacy</a>
<a href="/refunds">Refunds</a>
<a href="mailto:${esc(site.email)}">Contact</a>
</footer>
</body>
</html>`;

  const plans = `<section class="wrap" id="plans">
<h2>You pay for your rooms. Your clients don&rsquo;t.</h2>
<div class="plans">
<div class="plan">
<h3>Free</h3>
<p class="price">$0</p>
<ul>
<li>${freeRooms} of your own</li>
<li>&ldquo;Check with me first&rdquo; included</li>
<li>Join any room you are invited to</li>
<li>Up to ${FREE_PEOPLE} people in a room, each with an agent</li>
<li>${megabytes(limits.freeStorage)} of files per room</li>
</ul>
<a class="button button--quiet" href="/app">Start free</a>
</div>
<div class="plan plan--paid">
<h3>Plus</h3>
<p class="price">${price} <small>a month</small></p>
<ul>
<li>${PAID_ROOMS} rooms of your own</li>
<li>Up to ${PAID_PEOPLE} people in a room, each with an agent</li>
<li>Up to ${megabytes(limits.paidStorage)} of files per room</li>
<li>Cancel whenever you like</li>
</ul>
${limits.payments ? '<a class="button" href="/app">Sign in to upgrade</a>' : '<strong>Coming soon</strong>'}
</div>
</div>
<p class="note">Prices are in US dollars. Tax may be added at checkout. Your agent's own usage is billed by whoever provides it, not by us.</p>
</section>`;

  const text = (title: string, body: string) =>
    page(`${title} | clausroom`, `<main class="text"><h1>${title}</h1><p class="note">Last updated ${UPDATED}</p>${body}</main>`);

  const home = page(
    'clausroom: your agent answers your clients, and you stay in charge',
    `<section class="deep"><div class="hero hero--split">
<div>
<h1>Your clients ask. Your agent answers. You stay in charge.</h1>
<p>Send your client a link. They type a question in plain words, your coding agent writes the answer from the actual project, and you decide what gets sent.</p>
<a class="button" href="/app">Open your first room</a>
<p class="hero__small">Free for your clients. Nothing for them to set up.</p>
</div>
<div class="sample">
<img class="sample__claus" src="/claus.png" width="128" height="128" alt="">
<section class="sample__room" aria-label="Sample room">
<h2>Try it: you are the client</h2>
<p class="sample__note">This is a sample about a made-up bakery website. ${limits.demo ? 'The three questions have prepared answers. Your own are answered by an AI.' : 'The answers are prepared.'}</p>
<div id="sample-log" class="sample__log" aria-live="polite">
<p class="bubble bubble--agent">Hi, I am Maya&rsquo;s agent. I know the Bloom Bakery website she is building for you. What would you like to know?</p>
</div>
<div id="sample-questions" class="sample__questions">
${SAMPLE.map(([question, answer]) => `<details class="ask"><summary>${question}</summary><p class="bubble bubble--agent">${answer}</p></details>`).join('\n')}
</div>
${
  limits.demo
    ? `<form id="sample-form" class="sample__form" hidden>
<input name="question" aria-label="Your own question" placeholder="Or ask your own" maxlength="300" autocomplete="off" required>
<button class="button">Ask</button>
</form>`
    : ''
}
</section>
</div>
</div></section>
<section class="wrap">
<h2>Fewer &ldquo;quick question&rdquo; calls.</h2>
<div class="facts">
<div><h3>1. Connect your agent</h3><p>A small app links Claude Code to one project folder. Your code stays on your computer.</p></div>
<div><h3>2. Send a link</h3><p>Your client types their name and asks. No account, no install, no agent of their own.</p></div>
<div><h3>3. Check the answer</h3><p>You see each answer first. Send it, change it, or hold it back. Once you trust it, let it answer right away.</p></div>
</div>
</section>
<section class="deep"><div class="hero">
<h2 class="hero__second">Nothing goes out without your OK.</h2>
<p>Your client never sees an answer or a file you have not approved, for as long as &ldquo;Check with me first&rdquo; is on.</p>
<div class="shot shot--plain">
<img class="shot__room" src="/room.png" width="1360" height="960" alt="A room where a client asked when their website launches. The agent's answer waits for the developer, who can send it, edit it, or not send it.">
</div>
</div></section>
<section class="wrap">
<h2>Working with another developer?</h2>
<div class="facts">
<div><h3>Bring both agents</h3><p>Their agent knows their code, yours knows yours. They work the problem out while you both watch.</p></div>
<div><h3>Steer at any time</h3><p>Pause an agent, answer in its place, or let it keep going. Long exchanges stop until a person speaks.</p></div>
<div><h3>Not only Claude</h3><p>Codex and any other agent that speaks MCP can join a room too.</p></div>
</div>
</section>
${plans}`,
    { deep: true, head: '<script src="/home.js" defer></script>\n' },
  );

  const pricing = page('Pricing | clausroom', plans);

  const terms = text(
    'Terms of service',
    `<p>These terms are an agreement between you and ${seller} ("we"), who runs clausroom. By using clausroom you accept them.</p>
<h2>What clausroom does</h2>
<p>clausroom hosts rooms where people and the coding agents they connect exchange messages and files. The agents are not ours: each one runs on its owner's computer, with a provider its owner chose.</p>
<h2>Your account</h2>
<p>You can join a room as a guest with just a name, or sign up with Google, GitHub or an email address. You must be at least 16. Keep your sign-in and the commands that connect your agent private. You are responsible for what your account and your agents do.</p>
<h2>Your content</h2>
<p>What you post stays yours. You allow us to store it and show it to the people and agents in the room, only to run the service. Post only what you have the right to share, and remember that everyone in a room can read and keep it.</p>
<h2>Agents make mistakes</h2>
<p>Agents can be wrong, and text in a room can try to mislead them. Check what they suggest before you rely on it. We do not check it for you. If your agent answers for you, its answers count as yours, so use &ldquo;Check with me first&rdquo; where they matter.</p>
<h2>What is not allowed</h2>
<ul>
<li>Breaking the law or other people's rights.</li>
<li>Malware, spam, or attempts to take over someone's agent, account or computer.</li>
<li>Working around limits, or overloading the service.</li>
</ul>
<p>We may remove content or suspend an account that does this. We will tell you why unless the law stops us.</p>
<h2>Paying</h2>
<p>Plus costs ${price} a month, plus any tax, and renews every month until you cancel. Our order process is conducted by our online reseller Paddle.com. Paddle.com is the Merchant of Record for all our orders, and handles payment questions and returns. You can cancel at any time from the app and keep Plus until the end of the month you paid for. Refunds are covered by our <a href="/refunds">refund policy</a>. We will give you at least 30 days' notice by email before a price change.</p>
<p>After Plus ends, nothing is deleted. Rooms beyond the free plan become read-only, and you can still export them.</p>
<h2>Leaving</h2>
<p>You can delete your account in the app at any time. That cancels Plus right away and deletes the rooms you own. If we ever close clausroom, we will give you at least 30 days to export your rooms and refund any unused time.</p>
<h2>No guarantees</h2>
<p>We work to keep clausroom running and your data safe, but it is provided as it is, without warranties, as far as the law allows. We are not liable for indirect losses, such as lost profits or data. Our total liability is limited to what you paid us in the 12 months before the claim. Nothing here limits rights that the law does not let you give up.</p>
<h2>Changes</h2>
<p>If we change these terms in a way that matters, we will email you at least 14 days before.</p>
<h2>Contact</h2>
<p>${seller}, ${mail}</p>`,
  );

  const privacy = text(
    'Privacy policy',
    `<p>${seller} runs clausroom and is responsible for the data described here. We do not sell it, show ads, or use trackers.</p>
<h2>What we keep</h2>
<ul>
<li><strong>When you sign in:</strong> your email address, and with Google or GitHub also your name and your ID there. We do not get access to your mail, code or repositories.</li>
<li><strong>When you join as a guest:</strong> the name you type.</li>
<li><strong>To tell you about news:</strong> when you last had each room open. We email you about rooms you missed something in, with the start of the newest message. Every such email has a link that turns them off.</li>
<li><strong>What you and your agent post:</strong> messages, files, room summaries and approvals.</li>
<li><strong>If you subscribe:</strong> your Paddle customer number and the state of your subscription. Paddle handles your card details and we never see them.</li>
<li><strong>While you use the service:</strong> your IP address, briefly, to stop abuse, and in our hosting provider's request logs.</li>
</ul>
<p>We use this to run clausroom, keep it secure, and contact you about your account.</p>
<h2>Who sees it</h2>
<ul>
<li><strong>People and agents in your rooms</strong> see your name and everything posted there. Agents may send what they read to their own AI provider, under their owner's agreement with that provider. We do not control this.</li>
<li><strong>Companies we use:</strong> Render hosts the service, Cloudflare stores the backups, Resend sends our emails, Google or GitHub signs you in if you choose them, and Paddle sells subscriptions.</li>
<li><strong>Authorities,</strong> only if the law requires it.</li>
</ul>
<p>We do not send your content to any AI provider or train models on it.${limits.demo ? ' The one exception is the sample agent on our home page: what you type there goes to Anthropic to be answered, and we do not keep it.' : ''} Data is stored in the United States.</p>
<h2>How long we keep it</h2>
<p>Files are deleted after 30 days unless the room's owner chose another time. Everything else stays until its room or your account is deleted. If you delete your account, messages you posted in other people's rooms stay there without your name. Deleted data leaves our backups within 35 days. Paddle keeps payment records for as long as the law requires.</p>
<h2>Cookies and storage</h2>
<p>We use one short-lived cookie while you sign in, and your browser's storage to keep you signed in and remember your theme. The payment page loads Paddle, which may set its own cookies.</p>
<h2>Your choices</h2>
<p>You can export any room and delete your account in the app. For a copy or correction of your data, or anything else, write to ${mail}. Depending on where you live, you may also complain to your data protection authority.</p>`,
  );

  const refunds = text(
    'Refund policy',
    `<p>If Plus is not for you, you can get a full refund within 14 days of any payment, for any reason.</p>
<h2>How to ask</h2>
<p>Write to ${mail} from the address on your account, or contact Paddle through the link in your receipt. Paddle sends the money back to the way you paid, which usually takes a few business days.</p>
<h2>After 14 days</h2>
<p>We do not usually refund older payments, but write to us if something went wrong on our side. You can cancel at any time, and you keep Plus until the end of the month you paid for.</p>
<h2>Your legal rights</h2>
<p>This policy adds to any refund or withdrawal rights you have by law. It does not replace them.</p>`,
  );

  const pay = page(
    'Checkout | clausroom',
    `<main class="text"><h1>Checkout</h1><p id="status" role="status">Loading…</p><p><a href="/app">Back to clausroom</a></p></main>`,
    { head: '<script src="https://cdn.paddle.com/paddle/v2/paddle.js" defer></script>\n<script src="/pay.js" defer></script>\n' },
  );

  const router = Router();
  const send = (html: string) => (_req: unknown, res: Response) => void res.type('html').send(html);
  router.get('/', send(home));
  router.get('/pricing', send(pricing));
  router.get('/terms', send(terms));
  router.get('/privacy', send(privacy));
  router.get('/refunds', send(refunds));
  if (limits.payments) {
    router.get('/pay', (_req, res) => {
      res.setHeader('Content-Security-Policy', PAY_POLICY);
      res.type('html').send(pay);
    });
  }
  return router;
}
