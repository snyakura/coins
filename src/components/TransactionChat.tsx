import { Check, Copy, Image as ImageIcon, Send, X, Zap } from "lucide-react";
import jsQR from "jsqr";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { chatWithAI, prepareImage, readProof, type ProofRead } from "@/lib/ai-client";
import { supabase } from "@/lib/supabase";
import { api } from "@/lib/payments/api-client";

export type ChatMode = "deposit" | "withdraw" | "support";

type Flow = "deposit" | "withdraw";
type Asset = "USDT" | "WELTRADE" | "DERIV";
type PaymentGateway = "Ecocash" | "InnBucks" | "FNB BUSINESS ACCOUNT";
type Pending = "address" | "weltradeId" | "derivNick" | "derivConnect" | "";
type Stage =
  | "menu"
  | "asset"
  | "gateway"
  | "detail"
  | "amount"
  | "pay"
  | "send"
  | "proof"
  | "processing"
  | "payoutDetails"
  | "derivCode"
  | "derivReturn"
  | "name"
  | "live"
  | "statement"
  | "ended";

type CardRowData = { label: string; value: string; copy?: boolean };

type Msg =
  | { id: number; role: "bot" | "user"; kind: "text"; text: string; time: string; staff?: boolean }
  | { id: number; role: "bot"; kind: "pay"; amount: number; gateway: PaymentGateway; destination: string }
  | {
      id: number;
      role: "bot";
      kind: "send";
      title: string;
      netAmount: number;
      fee: number;
      grossAmount: number;
      rows: CardRowData[];
      qr?: string;
      steps?: string[];
      note?: string;
    }
  | { id: number; role: "user"; kind: "upload"; name: string; time: string }
  | { id: number; role: "bot"; kind: "read"; amount: number | null; reference: string; sender: string; confidence: number }
  | { id: number; role: "bot"; kind: "checks"; items: { ok: boolean; text: string }[] }
  | { id: number; role: "system"; kind: "pill"; tone: "ok" | "wait"; label: string; sub?: string };

type Ctx = {
  flow: Flow | null;
  asset: Asset | "";
  gateway: PaymentGateway | "";
  detail: string;
  pending: Pending;
  destination: string;
  amount: number;
  fee: number;
  netAmount: number;
  payoutName: string;
  payoutNumber: string;
  derivId: string; // id of the Deriv deposit / withdrawal record on our server
  derivRef: string; // its Deriv request id
};

const emptyCtx = (flow: Flow | null = null): Ctx => ({
  flow,
  asset: "",
  gateway: "",
  detail: "",
  pending: "",
  destination: "",
  amount: 0,
  fee: 0,
  netAmount: 0,
  payoutName: "",
  payoutNumber: "",
  derivId: "",
  derivRef: "",
});

const ASSETS: { id: Asset; label: string }[] = [
  { id: "USDT", label: "USDT (TRC20)" },
  { id: "WELTRADE", label: "Weltrade" },
  { id: "DERIV", label: "Deriv" },
];

const PAYMENT_GATEWAYS: { id: PaymentGateway; label: string }[] = [
  { id: "Ecocash", label: "EcoCash" },
  { id: "InnBucks", label: "InnBucks" },
  { id: "FNB BUSINESS ACCOUNT", label: "FNB Business Account" },
];

const QUICK_AMOUNTS = [10, 50, 100, 500, 1000];
const MIN_AMOUNT = 5;
const MAX_DEPOSIT = 2000;
const LARGE_PAYOUT = 200;
const DERIV_MAX_WITHDRAW = 2000; // the most Deriv lets our agent pay out in one withdrawal

const GATEWAY_DETAILS: Record<PaymentGateway, { name?: string; number?: string; bank?: string; accNumber?: string }> = {
  Ecocash: { name: "Marc Anthony Zhou", number: "+263 78 429 3089" },
  InnBucks: { name: "Marc Anthony Zhou", number: "+263 78 429 3089" },
  "FNB BUSINESS ACCOUNT": { bank: "FNB BUSINESS ACCOUNT", accNumber: "63051409861" },
};

const AUTO_APPROVE = false;
const USDT_TRC20_ACCOUNT = { address: "TPvTAj6W8AZQzsnu27TsPjUMR7tNJ9CHgP", qr: "/qr/usdt-trc20.png" };
const AGENT_NAME = "Coinspace";

const DETAIL_PROMPTS: Record<Exclude<Pending, "">, string> = {
  address: "Wallet address",
  weltradeId: "Weltrade user ID",
  derivNick: "Deriv nickname",
  derivConnect: "Your Deriv nickname",
};

let nextId = 0;
const newId = () => ++nextId;
const now = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const money = (n: number) => `$${n.toFixed(2)}`;
const plain = (n: number) => `$${+n.toFixed(2)}`;

const bot = (text: string): Msg => ({ id: newId(), role: "bot", kind: "text", text, time: now() });
const me = (text: string): Msg => ({ id: newId(), role: "user", kind: "text", text, time: now() });

/** Deriv transactions the chat keeps an eye on after the client is done (see the watch effect) */
type WatchKind = "deposit" | "withdrawal";

const watchDone = (kind: WatchKind, r: any) =>
  kind === "deposit"
    ? ["COMPLETED", "FAILED", "REJECTED", "CANCELLED"].includes(r.status)
    : ["FAILED", "REJECTED", "CANCELLED"].includes(r.status) || r.settlement_status === "SETTLEMENT_COMPLETED";

const watchText = (kind: WatchKind, r: any): string | null => {
  const ref = r.deriv_request_id ? ` Reference: ${r.deriv_request_id}.` : "";
  if (kind === "deposit") {
    switch (r.status) {
      case "PAYMENT_VERIFIED":
      case "PROCESSING_DERIV":
        return "✅ Your payment was verified. We're sending the funds to your Deriv account now.";
      case "COMPLETED":
        return `✅ Done! ${money(Number(r.net_amount))} has been credited to your Deriv account **${r.deriv_nickname}**.${ref}`;
      case "REJECTED":
        return `❌ We couldn't verify your payment. Tap “Talk to staff” if you need help.${ref}`;
      case "FAILED":
        return `❌ The transfer to your Deriv account didn't go through. Please talk to our staff.${ref}`;
      case "CANCELLED":
        return "This deposit was cancelled.";
      default:
        return null;
    }
  }
  switch (r.status) {
    case "COMPLETED":
      if (r.settlement_status === "SETTLEMENT_COMPLETED")
        return `✅ Your payout of **${money(Number(r.net_payout))}** has been sent to your ${r.payout_method} account (${r.payout_details}). Thank you!${ref}`;
      if (r.settlement_status === "SETTLEMENT_PROCESSING") return "💸 We've started sending your payout. It should reach you shortly.";
      return `✅ Deriv confirmed your withdrawal of **${money(Number(r.amount))}**.\n\nWe'll now send **${money(Number(r.net_payout))}** to your ${r.payout_method} account (${r.payout_details}). We'll update you here when it's been paid.${ref}`;
    case "REJECTED":
    case "FAILED":
      return `❌ ${r.error_message || "Deriv couldn't complete this withdrawal."} Please talk to our staff if you need help.${ref}`;
    case "CANCELLED":
      return "This withdrawal was cancelled.";
    default:
      return null;
  }
};

const DEPOSIT_FEE = 0.08; // 8% on deposits above $10
const SMALL_DEPOSIT_MAX = 10; // deposits of $10 or less pay a flat fee instead
const SMALL_DEPOSIT_FEE = 1;
const depositFee = (amount: number) => (amount <= SMALL_DEPOSIT_MAX ? SMALL_DEPOSIT_FEE : amount * DEPOSIT_FEE);
const IDLE_MS = 10 * 60 * 1000; // chats clear after 10 minutes with no activity
const WARN_MS = 8 * 60 * 1000; // warning shows 2 minutes before that
const SESSION_KEY = "cs_chat_session";
const WELTRADE_AGENT = "The Forex Mafia"; // what clients search for on Weltrade

const loadClient = (): { id: string; name: string; initials: string } | null => {
  try { return JSON.parse(localStorage.getItem("cs_client") || "null"); } catch { return null; }
};

/** What the staff dashboard stores for each message in the chat */
const toChatItem = (m: Msg): Record<string, unknown> | null => {
  const at = new Date().toISOString();
  switch (m.kind) {
    case "text": return m.staff ? null : { from: m.role === "user" ? "client" : "bot", text: m.text, at };
    case "pay": return { from: "pay", gateway: m.gateway, amount: m.amount, merchant: AGENT_NAME, code: "—", number: m.destination, reference: "—" };
    case "send": return { from: "bot", text: `${m.title}\n` + m.rows.map((r) => `${r.label}: ${r.value}`).join("\n"), at };
    case "read": return { from: "ai" };
    case "checks": return { from: "bot", text: m.items.map((i) => `${i.ok ? "✓" : "✗"} ${i.text}`).join("\n"), at };
    case "pill": return m.tone === "wait" ? { from: "checking" } : { from: "bot", text: `${m.label}${m.sub ? " — " + m.sub : ""}`, at };
    default: return null; // uploads are sent separately with their image link
  }
};

/** Reads a QR code image and returns the text inside it */
async function decodeQr(file: File): Promise<string | null> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const g = canvas.getContext("2d")!;
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const img = g.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(img.data, img.width, img.height)?.data ?? null;
}

const TRC20 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

const chip = "rounded-full border border-black bg-white px-4 py-1.5 text-sm font-bold text-black transition-colors hover:bg-black hover:text-white";
const textField = "h-12 min-w-0 flex-1 rounded-full bg-[#e9e9e5] px-5 text-sm outline-none placeholder:text-neutral-500 focus:ring-2 focus:ring-black/10";

function FormattedText({ text }: { text: string }) {
  const parts = text.split(/(\*\*.*?\*\*)/g);
  return (
    <span className="whitespace-pre-line">
      {parts.map((part, i) => {
        if (part.startsWith("**") && part.endsWith("**")) {
          return <strong key={i} className="font-bold">{part.slice(2, -2)}</strong>;
        }
        return part;
      })}
    </span>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };
  return (
    <button type="button" aria-label={`Copy ${label}`} onClick={copy} className="grid size-7 shrink-0 place-items-center rounded-md border border-white/20 text-white/80 hover:bg-white/10">
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

function CardRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 text-[13px]">
      <span className="shrink-0 text-white/60">{label}</span>
      <span className="flex min-w-0 items-center gap-2 font-semibold text-white">{children}</span>
    </div>
  );
}

export function TransactionChat({ mode, onClose }: { mode: ChatMode | null; onClose: () => void }) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [stage, setStage] = useState<Stage>("menu");
  const [flow, setFlow] = useState<Flow | null>(null);
  const [step, setStep] = useState(0);
  const [typing, setTyping] = useState(false);
  const [input, setInput] = useState("");
  const [custom, setCustom] = useState("");
  const [detailInput, setDetailInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [numberInput, setNumberInput] = useState("");
  const [pendingKind, setPendingKind] = useState<Pending>("");
  const [codeInput, setCodeInput] = useState("");
  const [watch, setWatch] = useState<{ kind: WatchKind; id: string } | null>(null);
  const watchSeen = useRef("");
  const resumeLock = useRef(false);
  const derivMarked = useRef(""); // id of the staff case that already carries its Deriv deposit marker

  const ctx = useRef<Ctx>(emptyCtx());
  const timers = useRef<number[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const aiHistory = useRef<{ role: "user" | "assistant"; content: string }[]>([]);

  const client = useRef<{ id: string; name: string; initials: string } | null>(null);
  const caseId = useRef<string | null>(null);
  const caseKind = useRef<"deposit" | "withdrawal" | "support">("deposit");
  const refCode = useRef("");
  const synced = useRef(0);
  const chatStart = useRef(0);
  const seenIds = useRef(new Set<string>());
  const seenStatus = useRef("review");
  const lastRead = useRef<ProofRead | null>(null);
  const msgsRef = useRef<Msg[]>([]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const history = useRef<{ stage: Stage; step: number; ctx: Ctx; len: number }[]>([]);
  const qrRef = useRef<HTMLInputElement>(null);
  const proofFile = useRef<{ file: File; name: string } | null>(null);
  const [liveCase, setLiveCase] = useState<string | null>(null);
  const [proofFailed, setProofFailed] = useState(false);
  const [backable, setBackable] = useState(false);
  const [idleWarn, setIdleWarn] = useState(false);
  const lastActivity = useRef(Date.now());

  const resetCase = () => {
    caseId.current = null;
    seenIds.current = new Set();
    seenStatus.current = "review";
    lastRead.current = null;
    chatStart.current = msgsRef.current.length;
    setLiveCase(null);
  };

  const appendChat = (id: string, item: object) => {
    queue.current = queue.current
      .then(() => supabase.rpc("client_append_chat", { _case_id: id, _item: item }))
      .catch(() => {});
  };

  const uploadProof = async (file: File, name: string) => {
    const id = caseId.current;
    if (!id) return;
    let url: string | undefined;
    try {
      const path = `${id}/${Date.now()}-${file.name.replace(/[^\w.-]/g, "_")}`;
      const { error } = await supabase.storage.from("receipts").upload(path, file, { contentType: file.type });
      if (!error) url = supabase.storage.from("receipts").getPublicUrl(path).data.publicUrl;
    } catch { /* ignore */ }
    appendChat(id, { from: "client", text: "Uploaded payment proof", name, image_url: url, at: new Date().toISOString() });
    proofFile.current = null;
  };

  /** Remember where the client is, so "Back" can return here */
  const checkpoint = () => {
    history.current.push({ stage, step, ctx: { ...ctx.current }, len: msgsRef.current.length });
    setBackable(true);
  };

  const touch = () => {
    lastActivity.current = Date.now();
    setIdleWarn(false);
  };

  /** Clears everything and starts a brand new chat */
  const startFresh = (note?: string) => {
    clearTimers();
    setMessages([]);
    setStage("menu");
    setFlow(null);
    setStep(0);
    setTyping(false);
    setInput("");
    setCustom("");
    setDetailInput("");
    setNameInput("");
    setNumberInput("");
    setPendingKind("");
    setCodeInput("");
    setWatch(null);
    ctx.current = emptyCtx();
    aiHistory.current = [];
    msgsRef.current = [];
    history.current = [];
    setBackable(false);
    setProofFailed(false);
    resetCase();
    client.current = loadClient();
    touch();
    if (note) push(bot(note));
    if (mode && !client.current) {
      setStage("name");
      respond([bot("Hi! Before we start, please tell us your full name.\n\nBy continuing you agree to our Terms and Privacy Policy (links at the bottom of the page).")]);
    } else if (mode) {
      startMode(mode);
    }
  };

  /** Puts a saved chat back exactly as the client left it */
  const restoreSession = (saved: any) => {
    clearTimers();
    client.current = loadClient();
    ctx.current = saved.ctx;
    caseId.current = saved.caseId;
    refCode.current = saved.refCode ?? "";
    caseKind.current = saved.caseKind ?? "deposit";
    seenStatus.current = saved.seenStatus ?? "review";
    synced.current = saved.caseId ? saved.messages.length : (saved.synced ?? 0); // everything shown was already sent, never send it again
    chatStart.current = saved.chatStart ?? 0;
    history.current = saved.history ?? [];
    seenIds.current = new Set<string>(saved.seen ?? []);
    msgsRef.current = saved.messages;
    setMessages(saved.messages);
    setStage(saved.stage);
    setStep(saved.step ?? 0);
    setFlow(saved.flow ?? null);
    setPendingKind(saved.pending ?? "");
    setProofFailed(!!saved.proofFailed);
    setBackable((saved.history ?? []).length > 0);
    setLiveCase(saved.caseId ?? null);
    setTyping(false);
    setInput("");
    setCustom("");
    setDetailInput("");
    touch();
  };

  const goBack = () => {
    if (typing) return;
    touch();
    const snap = history.current.pop();
    if (!snap) return;
    setBackable(history.current.length > 0);
    clearTimers();
    ctx.current = { ...snap.ctx };
    msgsRef.current = msgsRef.current.slice(0, snap.len);
    setMessages((m) => m.slice(0, snap.len));
    if (snap.stage === "menu") {
      // back at the choice between deposit and withdraw: say so, so the buttons have a question to answer
      const ask = bot("No problem. Would you like to deposit or withdraw?");
      msgsRef.current = [...msgsRef.current, ask];
      setMessages((m) => [...m, ask]);
    }
    setStage(snap.stage);
    setStep(snap.step);
    setFlow(snap.ctx.flow);
    setPendingKind(snap.ctx.pending);
    setDetailInput("");
    setCustom("");
    setInput("");
    setProofFailed(false);
  };

  const later = (fn: () => void, ms: number) => {
    timers.current.push(window.setTimeout(fn, ms));
  };
  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  const push = (...items: Msg[]) => setMessages((current) => [...current, ...items]);

  const respond = (items: Msg[], after?: () => void, gap = 750) => {
    setTyping(true);
    items.forEach((item, index) => {
      later(() => {
        setMessages((current) => [...current, item]);
        if (index === items.length - 1) {
          setTyping(false);
          after?.();
        }
      }, gap * (index + 1));
    });
  };

  const saveCaseToSupabase = async (read?: ProofRead, early = false, kind?: "support" | "statement") => {
    const c = ctx.current;
    const cl = client.current;
    if (!cl) return;
    if (read) lastRead.current = read;
    const r = read ?? lastRead.current;
    // A Deriv deposit case carries the id of its deposit on our payments server. The staff dashboard needs it to send the money to Deriv when staff press Approve.
    const isDerivDeposit = !kind && c.flow === "deposit" && c.asset === "DERIV";
    if (isDerivDeposit && !c.derivId) return; // never put a Deriv deposit in front of staff without its deposit id
    const derivDepositId = isDerivDeposit ? c.derivId : "";
    // A Deriv withdrawal case is a record for staff: Deriv already accepted it, staff only need to know and pay the client out.
    const isDerivWithdrawal = !kind && c.flow === "withdraw" && c.asset === "DERIV";
    if (isDerivWithdrawal && !c.derivId) return;
    const derivWithdrawalId = isDerivWithdrawal ? c.derivId : "";
    const first = !caseId.current;
    if (first) {
      caseId.current = crypto.randomUUID();
      refCode.current = "CS-" + Math.random().toString(36).slice(2, 7).toUpperCase();
      caseKind.current = kind ? "support" : c.flow === "withdraw" ? "withdrawal" : "deposit";
      setLiveCase(caseId.current);
    }
    const mismatch = !!r && r.amount !== null && Math.abs(r.amount - c.amount) >= 0.01;
    const flag = kind === "statement" ? "Statement requested"
      : kind === "support" ? "Live chat"
      : derivWithdrawalId ? "Deriv withdrawal"
      : early && !r ? "Awaiting proof"
      : mismatch ? "Amount mismatch"
      : c.amount > LARGE_PAYOUT ? "Over auto limit" : null;
    const detail = flag === "Statement requested" ? `Send statement to WhatsApp ${c.payoutNumber}`
      : flag === "Live chat" ? "Client is waiting for a reply"
      : flag === "Deriv withdrawal" ? `Deriv accepted this withdrawal. Pay ${money(c.netAmount)} to ${c.payoutName} - ${c.payoutNumber} (${c.gateway}).`
      : flag === "Amount mismatch" ? `Proof shows $${r?.amount} but client requested $${c.amount}`
      : flag === "Over auto limit" ? "Above auto-payout threshold — staff sign-off required"
      : flag === "Awaiting proof" ? "Client is still completing the transaction" : null;
    const backlog = first ? msgsRef.current.slice(chatStart.current).map(toChatItem).filter(Boolean) : null;
    if (first) synced.current = msgsRef.current.length;

    const p = queue.current.then(() =>
      supabase.rpc("client_upsert_case", {
        _case_id: caseId.current,
        _client_id: cl.id,
        _name: cl.name,
        _phone: c.payoutNumber || "",
        _kind: kind ? "support" : c.flow === "withdraw" ? "withdrawal" : "deposit",
        _amount: kind ? 0 : c.amount,
        _platform: kind === "statement" ? "Statement" : kind ? "Support" : derivDepositId || derivWithdrawalId ? `Deriv · ${c.gateway}` : c.gateway || c.asset || "Coinspace",
        _reference: r?.reference || refCode.current,
        _flag: flag,
        _flag_tone: mismatch || kind === "support" ? "danger" : "warn",
        _flag_detail: detail,
        _ai_read: r ? { amount: r.amount ?? 0, amount_mismatch: mismatch, reference: r.reference || "—", sender: r.sender || "—", confidence: Math.round(r.confidence), ...(derivDepositId ? { deriv_deposit_id: derivDepositId } : {}) } : null,
        _chat: backlog,
      }),
    );
    queue.current = p.catch(() => {});
    const res: any = await p;
    if (res?.error) console.error("case sync:", res.error.message);
    // The same id also goes into the case's chat, so staff can see it and it is stored even if the case row ignores extra fields.
    if (derivDepositId && caseId.current && !res?.error && derivMarked.current !== caseId.current) {
      derivMarked.current = caseId.current;
      appendChat(caseId.current, {
        from: "bot",
        text: `Deriv deposit ${c.derivRef} · ${money(c.netAmount)} to Deriv account ${c.detail}`,
        deriv_deposit_id: derivDepositId,
        deriv_request_id: c.derivRef,
        at: new Date().toISOString(),
      });
    }
    if (derivWithdrawalId && caseId.current && !res?.error && derivMarked.current !== caseId.current) {
      derivMarked.current = caseId.current;
      appendChat(caseId.current, {
        from: "bot",
        text: `Deriv withdrawal ${c.derivRef} · ${money(c.amount)} · pay ${money(c.netAmount)} to ${c.payoutName} - ${c.payoutNumber} (${c.gateway})`,
        deriv_withdrawal_id: derivWithdrawalId,
        deriv_request_id: c.derivRef,
        at: new Date().toISOString(),
      });
    }
  };

  const startFlow = (next: Flow) => {
    ctx.current = emptyCtx(next);
    resetCase();
    setProofFailed(false);
    setFlow(next);
    setStep(1);
    setStage("gateway");
    respond([
      bot(
        next === "deposit"
          ? "Please select your preferred payment gateway for your deposit:"
          : "Please select your preferred payment gateway for your withdrawal:"
      ),
    ]);
  };

  const startMode = (m: ChatMode) => {
    if (m === "support") {
      setStage("menu");
      respond([bot("Hi! I am the Coinspace assistant. How can I help you today?")]);
    } else begin(m, false);
  };

  const submitName = (raw: string) => {
    const name = raw.trim().replace(/\s+/g, " ");
    if (name.length < 2 || typing) return;
    const initials = name.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    client.current = { id: crypto.randomUUID(), name, initials };
    try { localStorage.setItem("cs_client", JSON.stringify(client.current)); } catch { /* ignore */ }
    push(me(name));
    startMode(mode as ChatMode);
  };

  // When the chat opens straight into Deposit or Withdraw, remember the menu too, so "Back" can return to it and the client can switch.
  const seedMenuBack = () => {
    if (history.current.length) return;
    history.current.push({ stage: "menu", step: 0, ctx: emptyCtx(), len: msgsRef.current.length });
    setBackable(true);
  };

  const begin = (next: Flow, record = true) => {
    if (record) checkpoint();
    else seedMenuBack();
    push(me(`I want to ${next}`));
    startFlow(next);
  };

  // Opening the chat: bring back the previous chat if it is less than 10 minutes old, otherwise start fresh
  useEffect(() => {
    if (!mode) return; // closing keeps everything in memory and in sessionStorage
    let saved: any = null;
    try { saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { saved = null; }
    if (saved?.v === 1 && Array.isArray(saved.messages) && saved.messages.length && Date.now() - Number(saved.at) < IDLE_MS) {
      restoreSession(saved);
      if ((mode === "deposit" || mode === "withdraw") && (saved.stage === "menu" || saved.stage === "ended")) begin(mode, false);
      else if (saved.stage === "derivReturn") void resumeAfterConnect(); // back from Deriv's sign-in page
      return;
    }
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
    startFresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  useEffect(() => clearTimers, []); // eslint-disable-line react-hooks/exhaustive-deps

  // save the chat after every settled change, so it survives closing the window or visiting another page
  useEffect(() => {
    if (!messages.length || typing || stage === "processing") return;
    const last = messages[messages.length - 1] as { role?: string; staff?: boolean };
    if (last.role === "user" || last.staff) touch();
    try {
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          v: 1, at: lastActivity.current, mode, messages, stage, step, flow, pending: pendingKind, ctx: ctx.current,
          caseId: caseId.current, refCode: refCode.current, caseKind: caseKind.current, seenStatus: seenStatus.current,
          synced: caseId.current ? messages.length : synced.current, chatStart: chatStart.current, proofFailed, history: history.current, seen: Array.from(seenIds.current),
        }),
      );
    } catch { /* storage blocked or full */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, typing, stage, step, flow, pendingKind, proofFailed, liveCase, backable]);

  // warn at 8 minutes of no activity, clear at 10
  useEffect(() => {
    if (!mode) return;
    const t = window.setInterval(() => {
      if (!msgsRef.current.length) return;
      const idle = Date.now() - lastActivity.current;
      if (idle >= IDLE_MS) {
        try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
        startFresh("Your chat was cleared after 10 minutes of no activity. You can start again any time.");
      } else setIdleWarn(idle >= WARN_MS);
    }, 10000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, typing]);

  // send every new chat message to the staff dashboard
  useEffect(() => {
    msgsRef.current = messages;
    const id = caseId.current;
    if (!id) return;
    const fresh = messages.slice(synced.current);
    synced.current = messages.length;
    fresh.map(toChatItem).forEach((item) => item && appendChat(id, item));
  }, [messages]);

  // messages from staff arrive instantly (live channel) with a slow check as a safety net
  useEffect(() => {
    if (!liveCase) return;
    const showStaff = (m: { id?: string; at?: string; text?: string }) => {
      const key = m.id ?? m.at ?? m.text ?? "";
      if (!m.text || seenIds.current.has(key)) return;
      seenIds.current.add(key);
      setMessages((cur) => [...cur, { ...bot(`**Coinspace team:** ${m.text}`), staff: true } as Msg]);
    };
    const showStatus = (status: string) => {
      if (status === "review") { seenStatus.current = "review"; return; }
      if (status === seenStatus.current) return;
      seenStatus.current = status;
      const text = caseKind.current === "support"
        ? "This chat was closed by our team. You can start a new one any time."
        : status === "approved" ? "✅ Your request has been approved by our team." : "❌ Your request was rejected. Tap “Talk to staff” if you need help.";
      setMessages((cur) => [...cur, { ...bot(text), staff: true } as Msg]);
      if (caseKind.current === "support") setStage((st) => (st === "live" ? "ended" : st));
    };

    const channel = supabase
      .channel(`case:${liveCase}`)
      .on("broadcast", { event: "staff" }, ({ payload }) => showStaff(payload as { id?: string; text?: string }))
      .on("broadcast", { event: "status" }, ({ payload }) => showStatus(String((payload as { status?: string }).status ?? "")))
      .subscribe();

    const poll = async () => {
      const { data } = await supabase.rpc("client_get_chat", { _case_id: liveCase });
      const row: any = Array.isArray(data) ? data[0] : data;
      if (!row) return;
      ((row.chat ?? []) as { from: string; id?: string; at?: string; text?: string }[]).filter((m) => m.from === "staff").forEach(showStaff);
      showStatus(row.status);
    };
    void poll(); // check straight away, for example when the chat is reopened
    const t = window.setInterval(poll, 8000);

    return () => {
      window.clearInterval(t);
      supabase.removeChannel(channel);
    };
  }, [liveCase]);

  // after the client is done, keep checking the Deriv deposit / withdrawal and tell them when it changes
  useEffect(() => {
    if (!watch) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<any>(watch.kind === "deposit" ? `/api/deposits/${watch.id}` : `/api/withdrawals/${watch.id}`);
        const row = r.deposit ?? r.withdrawal;
        if (stop || !row) return;
        const key = `${row.status}|${row.settlement_status ?? ""}`;
        if (key === watchSeen.current) return;
        watchSeen.current = key;
        const text = watchText(watch.kind, row);
        if (text) setMessages((cur) => [...cur, bot(text)]);
        if (watchDone(watch.kind, row)) setWatch(null);
      } catch { /* try again on the next round */ }
    };
    const t = window.setInterval(tick, 8000);
    void tick();
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [watch]);

  if (!mode) return null;

  const pickGateway = (gateway: PaymentGateway, label: string) => {
    if (typing) return;
    checkpoint();
    push(me(label));
    ctx.current.gateway = gateway;
    setStage("asset");
    respond([
      bot("Please choose your asset:\n\nNote: For USDT, transactions are strictly on the **TRC20 network**."),
    ]);
  };

  const askAmount = () => {
    setStage("amount");
    setStep(2);
    
    if (ctx.current.flow === "deposit") {
      respond([
        bot("How much would you like to deposit? (Min: $5, Max: $2,000)")
      ]);
    } else {
      respond([
        bot(
          ctx.current.asset === "DERIV"
            ? "How much would you like to withdraw from Deriv? (Min: $5, Max: $2,000)\n\nNote: Withdrawals of $1,000 or more will have a **5% fee** automatically subtracted from the requested amount.\n\nYou'll sign in to Deriv and confirm with a one-time code, so keep your Deriv email or phone close."
            : "How much would you like to withdraw? (Min: $5)\n\nNote: Withdrawals of $1,000 or more will have a **5% fee** automatically subtracted from the requested amount."
        )
      ]);
    }
  };

  const askDetail = (pending: Exclude<Pending, "">, text: string) => {
    ctx.current.pending = pending;
    setPendingKind(pending);
    setDetailInput("");
    setStage("detail");
    respond([bot(text)]);
  };

  const pickAsset = (asset: Asset, label: string) => {
    if (typing) return;
    checkpoint();
    push(me(label));
    ctx.current.asset = asset;
    const deposit = ctx.current.flow === "deposit";

    if (asset === "USDT") {
      ctx.current.destination = "USDT · TRC20";
      if (deposit) {
        askDetail("address", "Please paste your USDT TRC20 wallet address.");
      } else {
        askAmount();
      }
      return;
    }
    if (asset === "WELTRADE") {
      if (deposit) askDetail("weltradeId", "Please enter your Weltrade user ID.");
      else askAmount();
      return;
    }
    if (asset === "DERIV") {
      if (deposit) askDetail("derivNick", "What is your Deriv nickname?");
      else askAmount();
      return;
    }
  };

  const submitDetail = (raw: string) => {
    if (typing) return;
    const value = raw.trim();
    if (!value) return;
    setDetailInput("");
    if (ctx.current.pending === "derivConnect") {
      void connectDeriv(value);
      return;
    }
    if (ctx.current.pending === "derivNick" && !/^[A-Za-z0-9_.-]{2,64}$/.test(value)) {
      push(me(value));
      respond([bot("That doesn't look like a valid Deriv nickname (letters, numbers, dots, dashes and underscores only). Please check it and enter it again.")]);
      return;
    }
    if (ctx.current.pending === "address" && !TRC20.test(value)) {
      push(me(value));
      respond([bot("That doesn't look like a TRC20 address (it starts with T and is 34 characters). Please check it and paste it again, or upload the QR code.")]);
      return;
    }
    checkpoint();
    push(me(value));
    ctx.current.detail = value;
    ctx.current.pending = "";
    askAmount();
  };

  const destinationLabel = () => {
    const { asset, detail } = ctx.current;
    if (asset === "USDT") return "USDT · TRC20";
    if (asset === "WELTRADE") return `Weltrade · ID ${detail}`;
    if (asset === "DERIV") return `Deriv · ${detail}`;
    return "USDT wallet";
  };

  const sendCard = (amount: number, fee: number, netAmount: number): Msg => {
    const { asset } = ctx.current;
    const base = { id: newId(), role: "bot" as const, kind: "send" as const, title: "", netAmount, fee, grossAmount: amount };

    if (asset === "USDT") {
      return {
        ...base,
        title: "Send USDT (TRC20 Network Only)",
        rows: [
          { label: "Network", value: "TRC20" },
          { label: "Address", value: USDT_TRC20_ACCOUNT.address, copy: true },
        ],
        qr: USDT_TRC20_ACCOUNT.qr,
      };
    }

    if (asset === "WELTRADE" || asset === "DERIV") {
      const name = asset === "WELTRADE" ? "Weltrade" : "Deriv";
      const agent = asset === "WELTRADE" ? WELTRADE_AGENT : AGENT_NAME;
      return {
        ...base,
        title: `Deposit via ${name}`,
        rows: [{ label: "Search for", value: agent, copy: true }],
        steps: [
          `Log in to your ${name} account`,
          asset === "DERIV" ? "Go to Cashier → Deposit → Payment agents" : "Open the Deposit section",
          `Search for “${agent}”`,
          `Enter ${money(amount)} and confirm the deposit`,
          "Take a screenshot of the confirmation",
        ],
      };
    }

    return {
      ...base,
      title: "Send USDT",
      rows: [{ label: "Network", value: "TRC20" }],
      note: "Our team will share the deposit address here shortly.",
    };
  };

  const chooseAmount = (amount: number) => {
    if (typing) return;
    checkpoint();
    push(me(plain(amount)));
    ctx.current.amount = amount;

    const isWithdraw = ctx.current.flow === "withdraw";
    const fee = isWithdraw ? (amount >= 1000 ? amount * 0.05 : 0) : depositFee(amount);
    const netAmount = amount - fee;

    ctx.current.fee = fee;
    ctx.current.netAmount = netAmount;

    if (ctx.current.flow === "deposit") {
      const destination = destinationLabel();
      ctx.current.destination = destination;
      if (ctx.current.asset === "DERIV") {
        void createDerivDeposit(amount, destination);
        return;
      }
      setStage("pay");
      setStep(3);
      respond([
        bot(`Deposit: **${money(amount)}**\nFee${amount <= SMALL_DEPOSIT_MAX ? " (flat)" : ` (${DEPOSIT_FEE * 100}%)`}: −${money(fee)}\nAmount credited to your account: **${money(netAmount)}**`),
        bot(`Please send **${money(amount)}** using your selected gateway (${ctx.current.gateway}).`),
        { id: newId(), role: "bot", kind: "pay", amount, gateway: ctx.current.gateway as PaymentGateway, destination },
      ]);
      return;
    }

    if (ctx.current.asset === "DERIV") {
      // Deriv withdrawals go through Deriv's API: payout details first, then sign-in and code
      setStage("payoutDetails");
      setStep(3);
      respond([
        bot(
          fee > 0
            ? `Withdrawing **${money(amount)}**. A 5% fee (${money(fee)}) has been subtracted. You will receive a net total of **${money(netAmount)}**.`
            : `Withdrawing **${money(amount)}**.`
        ),
        bot(`Please enter the account name and number linked to your ${ctx.current.gateway} account to receive your payout.`),
      ]);
      return;
    }

    setStage("send");
    setStep(3);
    respond([
      bot(
        isWithdraw && fee > 0
          ? `Withdrawing **${money(amount)}**. A 5% fee (${money(fee)}) has been subtracted. You will receive a net total of **${money(netAmount)}**.`
          : `Withdrawing **${money(amount)}**.`
      ),
      sendCard(amount, fee, netAmount),
    ]);
  };

  const submitCustom = (raw: string) => {
    if (typing) return;
    const value = raw.trim();
    if (!value) return;
    setCustom("");
    const amount = parseFloat(value.replace(/[^0-9.]/g, ""));
    const derivWithdraw = ctx.current.flow === "withdraw" && ctx.current.asset === "DERIV";
    const max = ctx.current.flow === "deposit" ? MAX_DEPOSIT : derivWithdraw ? DERIV_MAX_WITHDRAW : Infinity;
    if (!Number.isFinite(amount) || amount < MIN_AMOUNT || amount > max) {
      push(me(value));
      respond([
        bot(ctx.current.flow === "deposit" || derivWithdraw ? "Please enter an amount between $5 and $2,000." : "Please enter an amount of $5 or more."),
      ]);
      return;
    }
    if (ctx.current.asset === "DERIV" && Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
      push(me(value));
      respond([bot("Please use at most 2 decimal places, for example 25.50.")]);
      return;
    }
    chooseAmount(amount);
  };

  const paid = () => {
    if (typing || stage !== "pay") return;
    checkpoint();
    push(me("I've paid"));
    setStage("proof");
    setStep(4);
    respond([bot("Thanks! Please upload a screenshot of your payment confirmation so we can verify it.")]);
  };

  const sent = () => {
    if (typing || stage !== "send") return;
    checkpoint();
    push(me("I've sent it"));
    setStage("proof");
    setStep(4);
    respond([bot("Thanks! Please upload a screenshot of your payment confirmation so we can verify it.")]);
  };

  const askAI = async (text: string) => {
    push(me(text));
    aiHistory.current = [...aiHistory.current, { role: "user" as const, content: text }].slice(-12);
    setTyping(true);
    try {
      const c = ctx.current;
      const context = [
        `Chat type: ${c.flow ?? "support"}`,
        `Current step: ${stage}`,
        c.asset ? `Asset chosen: ${c.asset}` : "",
        c.amount ? `Amount: ${money(c.amount)}` : "",
      ]
        .filter(Boolean)
        .join(". ");
      const reply = await chatWithAI(aiHistory.current, context, "transaction");
      aiHistory.current = [...aiHistory.current, { role: "assistant" as const, content: reply }];
      push(bot(reply));
    } catch {
      push(bot("Sorry, I couldn't answer that just now. Please try again in a moment."));
    } finally {
      setTyping(false);
    }
  };

  const runChecks = (read: ProofRead, duplicateRef = false) => {
    const { amount, flow: current } = ctx.current;
    const items: { ok: boolean; text: string }[] = [];

    const amountOk = read.amount !== null && Math.abs(read.amount - amount) < 0.01;
    items.push({
      ok: amountOk,
      text: amountOk
        ? `Amount matches request (${money(amount)})`
        : `Amount doesn't match (receipt: ${read.amount === null ? "not found" : money(read.amount)}, expected ${money(amount)})`,
    });

    if (read.currency && !/^(usd|us\$|\$)$/i.test(read.currency.trim())) {
      items.push({ ok: false, text: `Receipt currency is ${read.currency}, expected USD` });
    }

    const statusOk = read.status === "success";
    items.push({ ok: statusOk, text: statusOk ? "Payment shows as successful" : "Payment doesn't show as successful" });
    items.push({ ok: amount >= MIN_AMOUNT && (current === "withdraw" || amount <= MAX_DEPOSIT), text: "Within limits" });
    if (read.suspicious) {
      items.push({ ok: false, text: `Receipt may be edited or fake${read.signals.length ? ": " + read.signals.slice(0, 2).join(", ") : ""}` });
    }
    if (duplicateRef) items.push({ ok: false, text: "This payment reference was already used on another request" });
    return items;
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || stage !== "proof") return;
    const name = file.name.length > 22 ? `${file.name.slice(0, 19)}…` : file.name;
    push({ id: newId(), role: "user", kind: "upload", name, time: now() });
    setStage("processing");
    setTyping(true);

    const { amount, destination, flow: current } = ctx.current;
    setProofFailed(false);

    let read: ProofRead;
    try {
      const image = await prepareImage(file);
      read = await readProof({ mediaType: image.mediaType, data: image.data });
    } catch {
      setTyping(false);
      respond([bot("I couldn't read that screenshot just now. Please try uploading it again.")], () => setStage("proof"));
      return;
    }
    setTyping(false);

    if (!read.isReceipt) {
      setProofFailed(true);
      respond(
        [bot("That doesn't look like a payment confirmation. Please upload a clear screenshot of the receipt, or close the chat if you need to start again.")],
        () => setStage("proof"),
      );
      return;
    }

    let duplicateRef = false;
    if (read.reference) {
      const { data } = await supabase.rpc("proof_reference_used", { _reference: read.reference, _case_id: caseId.current });
      duplicateRef = data === true;
    }
    const items = runChecks(read, duplicateRef);
    const readCard: Msg = {
      id: newId(),
      role: "bot",
      kind: "read",
      amount: read.amount,
      reference: read.reference || "—",
      sender: read.sender || "—",
      confidence: Math.round(read.confidence),
    };
    const checksCard: Msg = { id: newId(), role: "bot", kind: "checks", items };

    // The case reaches the staff dashboard only now, after the proof was uploaded.
    // A withdrawal waits until payout details are submitted, unless the checks failed.
    lastRead.current = read;
    const derivDeposit = current === "deposit" && ctx.current.asset === "DERIV"; // paid out to Deriv by our payments server once staff approve it
    // A Deriv deposit reaches staff only after our payments server has accepted the proof (see submitDerivProof), whether or not the automated checks passed, so Approve works the moment they see it.
    const derivReady = derivDeposit;
    if (!derivReady && !(current === "withdraw" && items.every((i) => i.ok))) await saveCaseToSupabase(read);
    proofFile.current = { file, name };
    if (caseId.current) await uploadProof(file, name);

        if (!derivDeposit && !items.every((i) => i.ok)) {
      setProofFailed(true);
      respond(
        [
          readCard,
          checksCard,
          { id: newId(), role: "system", kind: "pill", tone: "wait", label: "Needs review" },
          bot("Some checks didn't pass. Your case has been sent to our staff review queue. You can upload a different screenshot, talk to our staff, or close the chat."),
        ],
        () => setStage("proof"),
        900,
      );
      return;
    }

    if (derivDeposit) {
      await submitDerivProof(file, read, readCard, checksCard, items.every((i) => i.ok));
      return;
    }

    if (current === "withdraw") {
      respond(
        [
          readCard,
          checksCard,
          bot("Proof received — thank you."),
          bot(`Please enter the account name and number linked to your ${ctx.current.gateway} account to receive your payout.`),
        ],
        () => {
          setStage("payoutDetails");
          setStep(4);
        },
        800,
      );
      return;
    }

    respond(
      [
        readCard,
        checksCard,
        { id: newId(), role: "system", kind: "pill", tone: "ok", label: "Checks passed", sub: "awaiting team confirmation" },
        bot(`Your proof passed automated checks. Our team will release ${money(ctx.current.netAmount)} to ${destination}.`),
      ],
      () => {
        setStage("ended");
        setStep(5);
      },
      900,
    );
  };

  const submitPayoutDetails = async () => {
    const name = nameInput.trim();
    const number = numberInput.trim();
    if (!name || !number || typing) return;

    setNameInput("");
    setNumberInput("");
    push(me(`Name: ${name}, Number: ${number}`));
    setStage("processing");
    setStep(4);

    ctx.current.payoutName = name;
    ctx.current.payoutNumber = number;

    if (ctx.current.asset === "DERIV" && ctx.current.flow === "withdraw") {
      void startDerivWithdrawal();
      return;
    }

    await saveCaseToSupabase();
    if (proofFile.current) await uploadProof(proofFile.current.file, proofFile.current.name);

    const { netAmount } = ctx.current;
    const wait: Msg = { id: newId(), role: "system", kind: "pill", tone: "wait", label: "We're checking, please wait" };

    respond(
      [
        wait,
        { id: newId(), role: "system", kind: "pill", tone: "ok", label: "Submitted", sub: "sent to queue" },
        bot(`Our team will confirm and send ${money(netAmount)} to your ${ctx.current.gateway} account (${name} - ${number}).`),
      ],
      () => {
        setStage("ended");
        setStep(5);
      },
      900,
    );
  };

  // ---------------------------------------------------------------------------
  // Deriv (real API). Everything below talks to OUR backend only; no Deriv secrets live in the browser.
  // ---------------------------------------------------------------------------
  const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : "Something went wrong. Please try again.");
  const errCode = (e: unknown) => (e as { code?: string } | null)?.code;

  const startWatch = (kind: WatchKind, row: any) => {
    watchSeen.current = `${row.status}|${row.settlement_status ?? ""}`;
    setWatch({ kind, id: String(row.id) });
  };

  /** Deposit: creates the record on our server. It also checks the Deriv nickname (dry run) before the client pays anything. */
  const createDerivDeposit = async (amount: number, destination: string) => {
    setTyping(true);
    try {
      const { deposit } = await api<any>("/api/deposits", {
        json: { amount, currency: "USD", paymentMethod: ctx.current.gateway, derivNickname: ctx.current.detail },
      });
      const fee = Number(deposit.fee);
      const net = Number(deposit.net_amount);
      ctx.current.fee = fee;
      ctx.current.netAmount = net;
      ctx.current.derivId = String(deposit.id);
      ctx.current.derivRef = String(deposit.deriv_request_id);
      setStage("pay");
      setStep(3);
      respond([
        bot(`Deposit: **${money(amount)}**\nFee${amount <= SMALL_DEPOSIT_MAX ? " (flat)" : ` (${+((fee / amount) * 100).toFixed(2)}%)`}: −${money(fee)}\nAmount credited to your Deriv account: **${money(net)}**`),
        bot(`Please send **${money(amount)}** using your selected gateway (${ctx.current.gateway}).`),
        { id: newId(), role: "bot", kind: "pay", amount, gateway: ctx.current.gateway as PaymentGateway, destination },
      ]);
    } catch (e) {
      setTyping(false);
      const code = errCode(e);
      if (code === "INVALID_NICKNAME" || code === "NicknameNotFound") {
        askDetail("derivNick", `${errText(e)}\n\nPlease enter your Deriv nickname again.`);
      } else if (code === "ClientCountryUnsupported") {
        askDetail("derivNick", `${errText(e)}\n\nPlease check that you are entering the nickname of your own Deriv account, then enter it again. If it still fails, please contact our team.`);
      } else {
        setStage("amount");
        respond([bot(errText(e))]);
      }
    }
  };

  /** Deposit: sends the proof to our server, then puts the case in the staff dashboard. Staff press Approve there, which sends the money to Deriv. */
  const submitDerivProof = async (file: File, read: ProofRead, readCard: Msg, checksCard: Msg, passed: boolean) => { const submitDerivProof = async (file: File, read: ProofRead, readCard: Msg, checksCard: Msg, passed: boolean) => {
    const id = ctx.current.derivId;
    if (!id) {
      respond([readCard, checksCard, bot("Something went wrong with this deposit. Please start a new deposit.")], () => {
        setStage("ended");
        setStep(5);
      });
      return;
    }
    setTyping(true);
    try {
      const img = await prepareImage(file); // small JPEG, always an accepted file type
      const bin = atob(img.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const ref = (read.reference || "").trim();
      const form = new FormData();
      form.set("file", new Blob([bytes], { type: "image/jpeg" }), "proof.jpg");
      form.set("reference", ref.length >= 3 ? ref.slice(0, 64) : ctx.current.derivRef);
      const { deposit } = await api<any>(`/api/deposits/${id}/proof`, { form });
      startWatch("deposit", deposit);
      // The proof is on our server now. Show the case to staff with its Deriv deposit id. A problem here must never send the client back to upload again (the server already has the proof).
      try {
        await saveCaseToSupabase(read);
        if (proofFile.current) await uploadProof(proofFile.current.file, proofFile.current.name);
      } catch (e) {
        console.error("case sync:", e);
      }
      if (!passed) setProofFailed(true);
      respond(
        [
          readCard,
          checksCard,
          passed
            ? { id: newId(), role: "system", kind: "pill", tone: "ok", label: "Checks passed", sub: "awaiting team confirmation" }
            : { id: newId(), role: "system", kind: "pill", tone: "wait", label: "Needs review" },
          bot(
            passed
              ? `Your proof passed automated checks. Once our team confirms it, ${money(ctx.current.netAmount)} will be sent to your Deriv account **${ctx.current.detail}**. Keep this chat open and we'll update you here.`
              : `Some automated checks didn't pass, so our team will review your proof by hand. Once they confirm your payment, ${money(ctx.current.netAmount)} will be sent to your Deriv account **${ctx.current.detail}**. Keep this chat open and we'll update you here. You can also upload a different screenshot.`,
          ),
        ],
        () => {
          if (passed) {
            setStage("ended");
            setStep(5);
          } else {
            setStage("proof");
          }
        },
        900,
      );
    } catch (e) {
      setTyping(false);
      setProofFailed(true);
      respond([readCard, checksCard, bot(errText(e))], () => setStage("proof"), 900);
    }
  };

  const askDerivConnect = (again: boolean) =>
    askDetail(
      "derivConnect",
      again
        ? "Your Deriv sign-in has expired or didn't complete. Please enter your Deriv nickname to sign in again."
        : "Next, sign in to Deriv so we can send your withdrawal request. You'll approve one permission on Deriv's own page (we never see your password).\n\nPlease enter your Deriv nickname to continue.",
    );

  /** Withdrawal, step 1: the client signs in on Deriv's own page, then comes straight back to this chat. */
  const connectDeriv = async (nick: string) => {
    push(me(nick));
    if (!/^[A-Za-z0-9_.-]{2,64}$/.test(nick)) {
      respond([bot("That doesn't look like a valid Deriv nickname. Please check it and enter it again.")]);
      return;
    }
    setTyping(true);
    try {
      const { url } = await api<{ url: string }>("/api/deriv/connect", { json: { nickname: nick } });
      ctx.current.pending = "";
      setPendingKind("");
      setStage("derivReturn");
      touch();
      try {
        sessionStorage.setItem("cs_pending_chat", "withdraw"); // reopens this chat when the client is back
        document.cookie = "cs_deriv_return=chat; Path=/; Max-Age=900; SameSite=Lax"; // tells the server to send them back here
      } catch { /* ignore */ }
      respond([bot("Opening Deriv's secure sign-in page. After you approve, you'll come straight back here to continue.")], () => later(() => window.location.assign(url), 700));
    } catch (e) {
      setTyping(false);
      respond([bot(errText(e))]);
    }
  };

  /** Withdrawal, step 2: if signed in to Deriv, create the withdrawal and ask Deriv to send the 6-digit code. */
  const startDerivWithdrawal = async () => {
    setTyping(true);
    try {
      const st = await api<any>("/api/deriv/status");
      if (st.connected) {
        await proceedDerivWithdrawal();
        return;
      }
      setTyping(false);
      askDerivConnect(false);
    } catch (e) {
      setTyping(false);
      setStage("payoutDetails");
      respond([bot(errText(e))]);
    }
  };

  const proceedDerivWithdrawal = async () => {
    const c = ctx.current;
    setTyping(true);
    try {
      if (!c.derivId) {
        const { withdrawal } = await api<any>("/api/withdrawals", {
          json: { amount: c.amount, currency: "USD", payoutMethod: c.gateway, payoutDetails: `${c.payoutName} - ${c.payoutNumber}` },
        });
        c.derivId = String(withdrawal.id);
        c.derivRef = String(withdrawal.deriv_request_id);
      }
      await api(`/api/withdrawals/${c.derivId}/request-verification`, { method: "POST" });
      setCodeInput("");
      setStage("derivCode");
      setStep(4);
      respond([
        { id: newId(), role: "system", kind: "pill", tone: "ok", label: "Connected to Deriv" },
        bot(`We've asked Deriv to send a **6-digit verification code** to your registered email or phone. Enter it below to confirm your withdrawal of **${money(c.amount)}**.`),
      ]);
    } catch (e) {
      setTyping(false);
      if (errCode(e) === "NEEDS_CONNECT") {
        askDerivConnect(true);
        return;
      }
      if (c.derivId) {
        setStage("derivCode");
        respond([bot(`${errText(e)} Tap “Resend code” to try again.`)]);
      } else {
        setStage("payoutDetails");
        respond([bot(errText(e))]);
      }
    }
  };

  /** Called when the chat reopens after Deriv's sign-in page */
  const resumeAfterConnect = async () => {
    if (resumeLock.current) return;
    resumeLock.current = true;
    const flag = new URLSearchParams(window.location.search).get("deriv");
    try { window.history.replaceState(null, "", window.location.pathname); } catch { /* ignore */ }
    try {
      if (flag === "ok") {
        push(bot("✅ Your Deriv account is connected."));
        await proceedDerivWithdrawal();
      } else {
        askDetail(
          "derivConnect",
          flag === "failed"
            ? "The Deriv connection didn't complete. Please enter your Deriv nickname to try again."
            : "Let's finish signing in to Deriv. Please enter your Deriv nickname to continue.",
        );
      }
    } finally {
      resumeLock.current = false;
    }
  };

  /** Withdrawal, step 3: the client enters the code. It goes straight to Deriv and is never shown or stored here. */
  const submitDerivCode = async (raw?: string) => {
    if (typing) return;
    const code = (raw ?? codeInput).replace(/\s/g, "");
    if (!/^\d{6}$/.test(code)) {
      respond([bot("Please enter the 6-digit code Deriv sent you.")]);
      return;
    }
    const id = ctx.current.derivId;
    if (!id) return;
    setCodeInput("");
    push(me("••••••"));
    setTyping(true);
    try {
      const { withdrawal } = await api<any>(`/api/withdrawals/${id}/verify`, { json: { code } });
      setTyping(false);
      afterWithdrawal(withdrawal);
    } catch (e) {
      if (errCode(e) === "NEEDS_CONNECT") {
        setTyping(false);
        askDerivConnect(true);
        return;
      }
      // ask our server where the withdrawal stands, so a failed one never leaves the client stuck
      const w = await api<any>(`/api/withdrawals/${id}`).then((r) => r.withdrawal).catch(() => null);
      setTyping(false);
      if (w && w.status !== "VERIFICATION_REQUIRED") {
        afterWithdrawal(w);
        return;
      }
      respond([bot(errText(e))]);
    }
  };

  const resendDerivCode = async () => {
    const id = ctx.current.derivId;
    if (typing || !id) return;
    setTyping(true);
    try {
      await api(`/api/withdrawals/${id}/request-verification`, { method: "POST" });
      setTyping(false);
      respond([bot("A new code is on its way from Deriv. Please enter the latest code.")]);
    } catch (e) {
      setTyping(false);
      if (errCode(e) === "NEEDS_CONNECT") {
        askDerivConnect(true);
        return;
      }
      respond([bot(errText(e))]);
    }
  };

  /** Shows the right message for wherever the withdrawal stands after Deriv's answer */
  const afterWithdrawal = (w: any) => {
    const done = () => {
      setStage("ended");
      setStep(5);
    };
    // Deriv accepted it: let staff know, for their records and for the manual payout. A failure here must never bother the client.
    if (["COMPLETED", "PROCESSING", "VERIFIED"].includes(w.status)) {
      void saveCaseToSupabase().catch((e) => console.error("case sync:", e));
    }
    if (w.status === "COMPLETED") {
      startWatch("withdrawal", w);
      respond(
        [{ id: newId(), role: "system", kind: "pill", tone: "ok", label: "Deriv confirmed" }, bot(watchText("withdrawal", w) ?? "✅ Deriv confirmed your withdrawal.")],
        done,
        900,
      );
      return;
    }
    if (w.status === "PROCESSING" || w.status === "VERIFIED") {
      startWatch("withdrawal", w);
      respond([bot("⏳ Deriv is processing your withdrawal. Keep this chat open and we'll update you here as soon as it's confirmed.")], done, 900);
      return;
    }
    if (w.status === "VERIFICATION_REQUIRED") {
      setStage("derivCode");
      respond([bot("Please request a new code with “Resend code”, then enter it.")]);
      return;
    }
    respond([bot(watchText("withdrawal", w) ?? "This withdrawal couldn't be completed. Please talk to our staff.")], done, 900);
  };

  const submit = () => {
    const value = input.trim();
    if (!value || typing) return;
    setInput("");
    if (stage === "name") return submitName(value);
    if (stage === "live") { push(me(value)); return; } // goes straight to the staff dashboard
    if (stage === "statement") return void submitStatementPhone(value);
    if (stage === "derivCode") return void submitDerivCode(value); // never send a code to the AI
    if (/statement/i.test(value)) return askStatement(value);
    if (value.includes("?")) return askAI(value);
    if (stage === "amount") return /\d/.test(value) ? submitCustom(value) : askAI(value);
    if (stage === "detail") return submitDetail(value);
    askAI(value);
  };

  const talkToStaff = async () => {
    if (typing) return;
    push(me("Talk to staff"));
    setProofFailed(false);
    setStage("live");
    // Keep using the current case only while staff still have it open. Once it was approved, rejected or closed, start a new chat for staff.
    let reuse = !!caseId.current;
    if (reuse) {
      const { data } = await supabase.rpc("client_get_chat", { _case_id: caseId.current });
      const row: any = Array.isArray(data) ? data[0] : data;
      // a closed chat is reopened with all its history; a finished transaction gets a new chat
      reuse = !!row && (row.status === "review" || caseKind.current === "support");
      if (reuse) seenStatus.current = "review";
    }
    if (!reuse) resetCase();
    if (!caseId.current) await saveCaseToSupabase(undefined, true, "support");
    respond([bot("You're now chatting with our team. We've alerted them and they'll reply here as soon as they can. Type your message below.")]);
  };

  const askStatement = (typed?: string) => {
    if (typing) return;
    resetCase();
    push(me(typed ?? "I need a statement"));
    setDetailInput("");
    setStage("statement");
    respond([bot("Our team will send your statement to your WhatsApp number. Which number should we use? (e.g. +263 77 123 4567)")]);
  };

  const submitStatementPhone = async (raw: string) => {
    const phone = raw.trim();
    if (typing || !phone) return;
    setDetailInput("");
    push(me(phone));
    if (!/^\+?[\d\s-]{9,16}$/.test(phone)) {
      respond([bot("Please enter a valid WhatsApp number, for example +263 77 123 4567.")]);
      return;
    }
    setStage("processing");
    ctx.current.payoutNumber = phone;
    await saveCaseToSupabase(undefined, true, "statement");
    respond([bot(`Done. Our team has been notified and will send your statement to ${phone} on WhatsApp.`)], () => setStage("ended"), 700);
  };

  const onQr = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || typing) return;
    let text: string | null = null;
    try { text = await decodeQr(file); } catch { text = null; }
    const address = text?.match(/T[1-9A-HJ-NP-Za-km-z]{33}/)?.[0];
    if (!address) {
      push(me("Uploaded QR code"));
      respond([bot("I couldn't read a USDT TRC20 address from that QR code. Please try a clearer image or paste the address instead.")]);
      return;
    }
    submitDetail(address);
  };

  const tag =
    flow === "deposit"
      ? { label: "DEPOSIT", className: "bg-emerald-500/20 text-emerald-400" }
      : flow === "withdraw"
        ? { label: "WITHDRAW", className: "bg-[#f0b90b]/20 text-[#f0b90b]" }
        : { label: "SUPPORT", className: "bg-white/10 text-white/70" };

  const renderMessage = (m: Msg) => {
    switch (m.kind) {
      case "text": {
        const mine = m.role === "user";
        return (
          <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[84%] rounded-2xl px-4 py-2.5 text-[15px] leading-6 ${mine ? "bg-[#0a0c0c] text-white" : "bg-[#fffffc] text-neutral-900 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"}`}>
              <FormattedText text={m.text} />
              <div className={`mt-0.5 font-mono text-[11px] ${mine ? "text-white/50" : "text-neutral-400"}`}>{m.time}</div>
            </div>
          </div>
        );
      }
      case "upload":
        return (
          <div key={m.id} className="flex justify-end">
            <div className="max-w-[88%] rounded-2xl bg-[#0a0c0c] px-4 py-2.5 text-[15px] text-white">
              <div className="flex items-center gap-2">
                <ImageIcon className="size-4 shrink-0" />
                <span className="truncate font-semibold">{m.name}</span>
                <span className="shrink-0 text-xs font-semibold">✓ Uploaded</span>
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-white/50">{m.time}</div>
            </div>
          </div>
        );
      case "pay": {
        const info = GATEWAY_DETAILS[m.gateway];
        return (
          <div key={m.id} className="rounded-2xl bg-[#0a0c0c] p-4 text-white">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold">
                <span className="grid size-6 place-items-center rounded-full border border-[#f0b90b] text-[#f0b90b]">
                  <Zap className="size-3" />
                </span>
                Pay via {m.gateway}
              </div>
              <span className="text-sm font-bold text-[#f0b90b]">{money(m.amount)}</span>
            </div>
            {info.name && <CardRow label="Account Name">{info.name}</CardRow>}
            {info.number && (
              <CardRow label="Number">
                {info.number}
                <CopyButton value={info.number} label="number" />
              </CardRow>
            )}
            {info.bank && <CardRow label="Bank">{info.bank}</CardRow>}
            {info.accNumber && (
              <CardRow label="Account Number">
                {info.accNumber}
                <CopyButton value={info.accNumber} label="account number" />
              </CardRow>
            )}
            <CardRow label="Funds delivered to">
              <span className="break-all text-right">{m.destination}</span>
            </CardRow>
            <button
              type="button"
              onClick={paid}
              disabled={stage !== "pay" || typing}
              className="mt-3 w-full rounded-xl bg-[#f0b90b] py-3 text-sm font-bold text-black transition-opacity hover:brightness-95 disabled:opacity-50"
            >
              I've paid
            </button>
          </div>
        );
      }
      case "send":
        return (
          <div key={m.id} className="rounded-2xl bg-[#0a0c0c] p-4 text-white">
            <div className="mb-2 flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2 text-sm font-bold">
                <span className="grid size-6 shrink-0 place-items-center rounded-full border border-[#f0b90b] text-[#f0b90b]">
                  <Zap className="size-3" />
                </span>
                <span className="truncate">{m.title}</span>
              </div>
              <span className="shrink-0 text-sm font-bold text-[#f0b90b]">{money(m.grossAmount)}</span>
            </div>
            {m.rows.map((row) => (
              <CardRow key={row.label} label={row.label}>
                <span className="break-all text-right">{row.value}</span>
                {row.copy && <CopyButton value={row.value} label={row.label} />}
              </CardRow>
            ))}
            {m.fee > 0 && (
              <>
                <CardRow label="5% Withdrawal Fee">{money(m.fee)}</CardRow>
                <CardRow label="Net Payout Amount">
                  <span className="text-[#f0b90b]">{money(m.netAmount)}</span>
                </CardRow>
              </>
            )}
            {m.qr && (
              <img
                src={m.qr}
                alt="Payment QR code"
                className="mx-auto mt-2 size-40 rounded-lg bg-white p-2"
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            {m.steps && (
              <ol className="mt-2 list-decimal space-y-1 pl-5 text-[13px] text-white/80">
                {m.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            )}
            {m.note && <p className="mt-2 text-[13px] text-white/70">{m.note}</p>}
            <button
              type="button"
              onClick={sent}
              disabled={stage !== "send" || typing}
              className="mt-3 w-full rounded-xl bg-[#f0b90b] py-3 text-sm font-bold text-black transition-opacity hover:brightness-95 disabled:opacity-50"
            >
              I've sent it
            </button>
          </div>
        );
      case "read":
        return (
          <div key={m.id} className="max-w-[84%] rounded-2xl bg-[#fffffc] p-4 shadow-[0_1px_2px_rgba(0,0,0,0.06)]">
            <h3 className="mb-2 text-[15px] font-bold">What the AI read</h3>
            <div className="space-y-1 text-[13px]">
              <div className="flex justify-between gap-4"><span>Amount</span><span className="font-bold">{m.amount === null ? "—" : money(m.amount)}</span></div>
              <div className="flex justify-between gap-4"><span>Reference</span><span className="font-mono">{m.reference}</span></div>
              <div className="flex justify-between gap-4"><span>Sender</span><span className="font-mono">{m.sender}</span></div>
            </div>
            <div className="mt-3 font-mono text-[11px] uppercase tracking-wide">Read confidence {m.confidence}%</div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-neutral-200">
              <div className="h-full rounded-full bg-[#f0b90b]" style={{ width: `${m.confidence}%` }} />
            </div>
          </div>
        );
      case "checks":
        return (
          <div key={m.id} className="max-w-[84%] rounded-2xl bg-[#fffffc] p-4 shadow-[0_1px_2px_rgba(0,0,0,0.06)]">
            <h3 className="mb-2 text-[15px] font-bold">Rule checks</h3>
            <ul className="space-y-1 text-[14px]">
              {m.items.map((item) => (
                <li key={item.text}><span className={`mr-1.5 ${item.ok ? "text-emerald-600" : "text-red-600"}`}>{item.ok ? "✓" : "✗"}</span>{item.text}</li>
              ))}
            </ul>
          </div>
        );
      case "pill":
        return (
          <div key={m.id} className="flex justify-center">
            <span className={`rounded-full px-4 py-1.5 text-sm font-bold ${m.tone === "ok" ? "bg-emerald-100 text-emerald-600" : "bg-[#f7edc3] text-[#a8780a]"}`}>
              {m.tone === "wait" && <span className="mr-1.5">•••</span>}
              {m.label}
              {m.sub && <span className="ml-1 text-xs font-medium"> · {m.sub}</span>}
            </span>
          </div>
        );
    }
  };

  const showTray = !typing && stage !== "processing";

  return (
    <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" onMouseDown={onClose}>
      <aside
        className="absolute inset-y-0 right-0 flex w-full max-w-[500px] animate-slide-in flex-col overflow-hidden bg-[#f4f4f1] shadow-panel"
        onMouseDown={(event) => event.stopPropagation()}
        aria-label="Coinspace chatbot"
      >
        <header className="bg-[#080a0a] px-5 pb-3 pt-4 text-white">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[#f0b90b]"><img src="/bull.svg" alt="" className="size-7" /></span>
              <div className="min-w-0">
                <h2 className="truncate text-[17px] font-bold leading-tight">Coinspace Assistant</h2>
                <p className="flex items-center gap-1.5 text-xs text-white/60">
                  <span className="size-1.5 rounded-full bg-white/50" />
                  Online · replies instantly
                </p>
              </div>
            </div>
            <button type="button" onClick={onClose} aria-label="Close chat" className="grid size-9 place-items-center rounded-md text-white hover:bg-white/10">
              <X className="size-6" />
            </button>
          </div>
          <div className="mt-2.5 flex items-center justify-between">
            <span className={`rounded-md px-2 py-0.5 text-[10px] font-bold tracking-wider ${tag.className}`}>{tag.label}</span>
            {flow && (
              <div className="flex gap-1" aria-label={`Step ${step} of 5`}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <span key={n} className={`h-[3px] w-5 rounded-full transition-colors ${n <= step ? "bg-[#f0b90b]" : "bg-white/20"}`} />
                ))}
              </div>
            )}
          </div>
        </header>

        <div className="bg-[#fff3cd] border-b border-[#ffeba1] px-4 py-2.5 text-xs font-semibold text-[#856404]">
          Please ensure all submitted details are accurate. The company is not liable for incorrect inputs.
        </div>

        <div className={`border-b px-4 py-1.5 text-[11px] font-semibold ${idleWarn ? "border-[#f3b8b8] bg-[#fde8e8] text-[#9b1c1c]" : "border-black/5 bg-[#f4f4f1] text-black/55"}`}>
          {idleWarn
            ? "⏳ This chat will clear in about 2 minutes. Send a message to keep it."
            : "Chats clear after 10 minutes of no activity. You can close this window and come back before then."}
        </div>

        <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {messages.map((m) => (
            <div key={m.id} className="anim-msg-in">{renderMessage(m)}</div>
          ))}
          {typing && (
            <div className="flex justify-start">
              <div className="flex gap-1 rounded-2xl bg-[#fffffc] px-4 py-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.06)]">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="anim-dot size-1.5 rounded-full bg-neutral-500" style={{ animationDelay: `${i * 150}ms` }} />
                ))}
              </div>
            </div>
          )}
        </div>

        {showTray && (
          <div className="space-y-2 px-4 pb-2 pt-2">
            {backable && !caseId.current && !["menu", "name", "live", "processing", "ended", "derivCode", "derivReturn"].includes(stage) && (
              <button type="button" onClick={goBack} className="text-sm font-bold text-black/70 hover:text-black hover:underline">
                ← Back
              </button>
            )}
            {stage === "menu" && (
              <div className="flex flex-wrap gap-2">
                <button className={chip} onClick={() => begin("deposit")}>Deposit</button>
                <button className={chip} onClick={() => begin("withdraw")}>Withdraw</button>
                <button className={chip} onClick={talkToStaff}>Talk to staff</button>
              </div>
            )}

            {stage === "gateway" && (
              <div className="flex flex-wrap gap-2">
                {PAYMENT_GATEWAYS.map((g) => (
                  <button key={g.id} className={chip} onClick={() => pickGateway(g.id, g.label)}>{g.label}</button>
                ))}
              </div>
            )}

            {stage === "asset" && (
              <div className="flex flex-wrap gap-2">
                {ASSETS.map((a) => (
                  <button key={a.id} className={chip} onClick={() => pickAsset(a.id, a.label)}>{a.label}</button>
                ))}
              </div>
            )}

            {stage === "detail" && pendingKind === "address" && (
              <button
                type="button"
                onClick={() => qrRef.current?.click()}
                className="w-full rounded-lg border border-dashed border-[#d8b840] bg-[#faf3cf] px-3 py-2 text-[13px] font-semibold text-[#8a6d1a] hover:brightness-95"
              >
                Upload a QR code of your wallet instead
              </button>
            )}

            {(stage === "detail" || stage === "statement") && (
              <div className="flex gap-2">
                <input
                  value={detailInput}
                  onChange={(e) => setDetailInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (stage === "statement" ? void submitStatementPhone(detailInput) : submitDetail(detailInput))}
                  placeholder={stage === "statement" ? "WhatsApp number, e.g. +263 77 123 4567" : pendingKind ? DETAIL_PROMPTS[pendingKind] : ""}
                  className={textField}
                />
                <button className="rounded-full bg-black px-5 text-sm font-bold text-white hover:bg-neutral-800" onClick={() => (stage === "statement" ? void submitStatementPhone(detailInput) : submitDetail(detailInput))}>
                  Continue
                </button>
              </div>
            )}

            {stage === "amount" && (
              <>
                <div className="flex flex-wrap gap-2">
                  {QUICK_AMOUNTS.map((a) => (
                    <button key={a} className={chip} onClick={() => chooseAmount(a)}>${a}</button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <input
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && submitCustom(custom)}
                    inputMode="decimal"
                    placeholder="$ Custom amount"
                    className={textField}
                  />
                  <button className="rounded-full bg-black px-5 text-sm font-bold text-white hover:bg-neutral-800" onClick={() => submitCustom(custom)}>
                    Continue
                  </button>
                </div>
              </>
            )}

            {stage === "pay" && (
              <div className="rounded-lg bg-[#faf3cf] px-3 py-2 text-[13px] text-[#8a6d1a]">
                Pay from your {ctx.current.gateway} app, then tap “I've paid” above.
              </div>
            )}

            {stage === "send" && (
              <div className="rounded-lg bg-[#faf3cf] px-3 py-2 text-[13px] text-[#8a6d1a]">
                Complete the transfer, then tap “I've sent it” above.
              </div>
            )}

            {stage === "proof" && (
              <>
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="w-full rounded-lg border border-dashed border-[#d8b840] bg-[#faf3cf] px-3 py-2.5 text-[13px] font-semibold text-[#8a6d1a] hover:brightness-95"
                >
                  {proofFailed ? "Upload a different screenshot" : "Tap to upload your payment screenshot"}
                </button>
                {proofFailed && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button className={chip} onClick={talkToStaff}>Talk to staff</button>
                    <button className="px-3 py-1.5 text-sm font-bold text-black hover:underline" onClick={onClose}>Close chat</button>
                  </div>
                )}
              </>
            )}

            {stage === "live" && (
              <div className="rounded-lg bg-[#faf3cf] px-3 py-2 text-[13px] text-[#8a6d1a]">
                You're chatting with our team. Type your message below. They'll reply here.
              </div>
            )}

            {stage === "payoutDetails" && (
              <div className="space-y-2">
                <input
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Account Name (e.g. John Doe)"
                  className={textField}
                  style={{ width: "100%" }}
                />
                <div className="flex gap-2">
                  <input
                    value={numberInput}
                    onChange={(e) => setNumberInput(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && submitPayoutDetails()}
                    inputMode="tel"
                    placeholder="Account / Phone Number"
                    className={textField}
                  />
                  <button className="rounded-full bg-black px-5 text-sm font-bold text-white hover:bg-neutral-800" onClick={submitPayoutDetails}>
                    Submit
                  </button>
                </div>
              </div>
            )}

            {stage === "derivReturn" && (
              <div className="rounded-lg bg-[#faf3cf] px-3 py-2 text-[13px] text-[#8a6d1a]">Taking you to Deriv to sign in…</div>
            )}

            {stage === "derivCode" && (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    onKeyDown={(e) => e.key === "Enter" && void submitDerivCode()}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="6-digit code from Deriv"
                    className={textField}
                  />
                  <button
                    className="rounded-full bg-black px-5 text-sm font-bold text-white hover:bg-neutral-800 disabled:opacity-50"
                    disabled={codeInput.length !== 6}
                    onClick={() => void submitDerivCode()}
                  >
                    Confirm
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button className={chip} onClick={() => void resendDerivCode()}>Resend code</button>
                  <button className={chip} onClick={talkToStaff}>Talk to staff</button>
                </div>
              </div>
            )}

            {stage === "ended" && (
              <div className="flex flex-wrap items-center gap-2">
                <button className="rounded-full bg-[#f0b90b] px-4 py-2 text-sm font-bold text-black hover:brightness-95" onClick={() => begin("deposit")}>+ New deposit</button>
                <button className="rounded-full border border-black bg-white px-4 py-2 text-sm font-bold text-black hover:bg-black hover:text-white" onClick={() => begin("withdraw")}>New withdrawal</button>
                <button className={chip} onClick={talkToStaff}>Talk to staff</button>
                <button className={chip} onClick={() => askStatement()}>Request statement</button>
                <button className="px-3 py-2 text-sm font-bold text-black hover:underline" onClick={onClose}>Close chat</button>
              </div>
            )}
          </div>
        )}

        <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
        <input ref={qrRef} type="file" accept="image/*" className="hidden" onChange={onQr} />

        <div className="flex items-center gap-2 px-4 pb-4 pt-1">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            placeholder="Type a message..."
            className={textField}
          />
          <button type="button" onClick={submit} aria-label="Send message" className="grid size-12 shrink-0 place-items-center rounded-full bg-black text-white hover:bg-neutral-800">
            <Send className="size-5" />
          </button>
        </div>
      </aside>
    </div>
  );
}