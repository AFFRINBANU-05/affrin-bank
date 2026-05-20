import { useState, useEffect } from "react";
import {
  collection, doc, onSnapshot, query, where,
  runTransaction, setDoc, updateDoc, getDocs,
  serverTimestamp, getDoc,
} from "firebase/firestore";
import { signInWithEmailAndPassword } from "firebase/auth";
import { privateDb } from "./firebasePrivate";
import { hubDb, hubAuth } from "./firebaseHub";

const BANK_ID   = import.meta.env.VITE_BANK_ID;
const BANK_NAME = import.meta.env.VITE_BANK_NAME;
const IFSC      = import.meta.env.VITE_IFSC_CODE;

const fmt = (paise) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 })
    .format(paise / 100);

const fmtTime = (val) => {
  if (!val) return "—";
  const date = val?.toDate ? val.toDate() : new Date(val);
  return date.toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
};

const signInToHub = async () => {
  try {
    await signInWithEmailAndPassword(
      hubAuth,
      import.meta.env.VITE_HUB_BANK_EMAIL,
      import.meta.env.VITE_HUB_BANK_PASSWORD,
    );
    console.log("[HUB AUTH] Signed in");
  } catch (err) {
    console.warn("[HUB AUTH] Failed:", err.message);
  }
};

const processIncoming = async (transfer) => {
  const { transferId, fromBankId, amount } = transfer;
  const toAccountNumber = transfer.toAccountId;
  const hubRef   = doc(hubDb, "interbank_transfers", transferId);
  const localRef = doc(privateDb, "transactions", transferId);

  const q    = query(collection(privateDb, "accounts"), where("accountNumber", "==", toAccountNumber));
  const snap = await getDocs(q);

  if (snap.empty) {
    await updateDoc(hubRef, { status: "failed", failureReason: `Account ${toAccountNumber} not found in ${BANK_ID}`, completedAt: serverTimestamp() });
    return;
  }

  const recipientDoc = snap.docs[0];
  const toRef = doc(privateDb, "accounts", recipientDoc.id);

  try {
    await runTransaction(privateDb, async (txn) => {
      const toSnap    = await txn.get(toRef);
      const localSnap = await txn.get(localRef);
      if (localSnap.exists()) throw new Error("DUPLICATE");
      if (!toSnap.exists())   throw new Error("Account not found");
      txn.update(toRef, { balance: toSnap.data().balance + amount, updatedAt: serverTimestamp() });
      txn.set(localRef, {
        transactionId: transferId, direction: "credit", fromBankId,
        toBankId: BANK_ID, toAccountId: recipientDoc.id, accountName: toSnap.data().name || "",
        amount, currency: "INR", status: "completed", mode: transfer.mode,
        createdAt: serverTimestamp(), completedAt: serverTimestamp(),
      });
    });
    await updateDoc(hubRef, { status: "completed", completedAt: serverTimestamp() });
  } catch (err) {
    if (err.message === "DUPLICATE") return;
    await updateDoc(hubRef, { status: "failed", failureReason: err.message, completedAt: serverTimestamp() });
  }
};

let _unsubIncoming = null;
let _unsubStatus   = null;

const startListeners = () => {
  const incomingQ = query(
    collection(hubDb, "interbank_transfers"),
    where("toBankId", "==", BANK_ID),
    where("status", "==", "pending"),
  );
  _unsubIncoming = onSnapshot(incomingQ, async (snapshot) => {
    for (const change of snapshot.docChanges()) {
      if (change.type !== "added" && change.type !== "modified") continue;
      const transfer = { id: change.doc.id, ...change.doc.data() };
      await processIncoming(transfer).catch(console.error);
    }
  }, (err) => console.error("[LISTENER] Incoming:", err.message));

  const statusQ = query(
    collection(hubDb, "interbank_transfers"),
    where("fromBankId", "==", BANK_ID),
  );
  _unsubStatus = onSnapshot(statusQ, async (snapshot) => {
    for (const change of snapshot.docChanges()) {
      if (change.type !== "added" && change.type !== "modified") continue;
      const transfer = { id: change.doc.id, ...change.doc.data() };
      if (transfer.status === "pending") continue;
      const localRef  = doc(privateDb, "transactions", transfer.transferId ?? transfer.id);
      const localSnap = await getDoc(localRef);
      if (localSnap.exists() && localSnap.data().direction === "debit") {
        await updateDoc(localRef, { status: transfer.status, completedAt: serverTimestamp(), failureReason: transfer.failureReason ?? null });
      }
    }
  }, (err) => console.error("[LISTENER] Status:", err.message));
};

const stopListeners = () => { _unsubIncoming?.(); _unsubStatus?.(); };

const initiateInterbankTransfer = async ({ fromAccountId, toAccountId, toBankId, amountPaise, mode }) => {
  const transferRef = doc(collection(privateDb, "transactions"));
  const transferId  = transferRef.id;
  const fromRef     = doc(privateDb, "accounts", fromAccountId);

  await runTransaction(privateDb, async (txn) => {
    const fromSnap = await txn.get(fromRef);
    if (!fromSnap.exists())                    throw new Error("Account not found.");
    if (fromSnap.data().balance < amountPaise) throw new Error("Insufficient balance.");
    txn.update(fromRef, { balance: fromSnap.data().balance - amountPaise, updatedAt: serverTimestamp() });
    txn.set(transferRef, {
      transactionId: transferId, direction: "debit", fromAccountId, toAccountId,
      fromBankId: BANK_ID, toBankId, accountName: fromSnap.data().name || "",
      amount: amountPaise, currency: "INR", status: "pending", mode, createdAt: serverTimestamp(),
    });
  });

  try {
    await setDoc(doc(hubDb, "interbank_transfers", transferId), {
      transferId, fromBankId: BANK_ID, toBankId, fromAccountId, toAccountId,
      amount: amountPaise, currency: "INR", mode, status: "pending",
      createdAt: serverTimestamp(), completedAt: null, failureReason: null,
    });
  } catch (hubErr) {
    await updateDoc(transferRef, { status: "failed", failureReason: "Hub write failed: " + hubErr.message });
    throw new Error("Transfer failed — hub write error.");
  }

  return transferId;
};

// ── UI ────────────────────────────────────────────────────────────────────────

function StatusBadge({ status }) {
  const map = {
    completed: { bg: "#e6f7ee", color: "#1a7a45", label: "Completed" },
    pending:   { bg: "#fff8e1", color: "#a06800", label: "Pending" },
    failed:    { bg: "#fdecea", color: "#c0392b", label: "Failed" },
  };
  const s = map[status] || map.pending;
  return (
    <span style={{ background: s.bg, color: s.color, fontSize: 11, fontWeight: 600, padding: "2px 9px", borderRadius: 20, letterSpacing: 0.3, fontFamily: "monospace" }}>
      {s.label}
    </span>
  );
}

function Sidebar({ active, setActive, hubConnected }) {
  const links = [
    { id: "dashboard", icon: "⬡", label: "Overview" },
    { id: "accounts",  icon: "◎", label: "Accounts" },
    { id: "create",    icon: "＋", label: "New Account" },
    { id: "transfer",  icon: "⇌", label: "Transfer" },
    { id: "history",   icon: "≡", label: "History" },
    { id: "network",   icon: "◉", label: "Network" },
  ];
  return (
    <aside style={{ width: 220, minHeight: "100vh", background: "#0a0f1e", display: "flex", flexDirection: "column", padding: "0 0 2rem", position: "fixed", left: 0, top: 0, bottom: 0, zIndex: 10 }}>
      <div style={{ padding: "2rem 1.5rem 1.5rem", borderBottom: "1px solid rgba(255,255,255,0.06)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ width: 34, height: 34, borderRadius: 10, background: "linear-gradient(135deg, #4f8ef7, #9b6ef3)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16, color: "#fff", fontWeight: 700 }}>
            {BANK_NAME?.[0] || "B"}
          </div>
          <div>
            <div style={{ color: "#fff", fontWeight: 700, fontSize: 14, letterSpacing: 0.3 }}>{BANK_NAME}</div>
            <div style={{ color: "#6b7a9e", fontSize: 10, letterSpacing: 0.8, textTransform: "uppercase" }}>{IFSC}</div>
          </div>
        </div>
      </div>
      <nav style={{ flex: 1, padding: "1.2rem 0.75rem" }}>
        {links.map(l => (
          <button key={l.id} onClick={() => setActive(l.id)} style={{
            width: "100%", display: "flex", alignItems: "center", gap: 12,
            padding: "10px 14px", borderRadius: 10, marginBottom: 2,
            background: active === l.id ? "rgba(79,142,247,0.15)" : "transparent",
            border: active === l.id ? "1px solid rgba(79,142,247,0.25)" : "1px solid transparent",
            color: active === l.id ? "#4f8ef7" : "#8899bb",
            cursor: "pointer", fontSize: 13.5, fontWeight: active === l.id ? 600 : 400, letterSpacing: 0.2, transition: "all 0.15s",
          }}>
            <span style={{ fontSize: 16, width: 20, textAlign: "center" }}>{l.icon}</span>
            {l.label}
          </button>
        ))}
      </nav>
      <div style={{ margin: "0 0.75rem", padding: "12px 14px", borderRadius: 10, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.06)" }}>
        <div style={{ fontSize: 10, color: "#6b7a9e", letterSpacing: 0.8, marginBottom: 4, textTransform: "uppercase" }}>Hub Status</div>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: hubConnected ? "#22c55e" : "#f59e0b", boxShadow: hubConnected ? "0 0 6px #22c55e" : "0 0 6px #f59e0b" }}></span>
          <span style={{ color: "#a0b4cc", fontSize: 12 }}>{hubConnected ? "Connected to BMS Hub" : "Connecting…"}</span>
        </div>
      </div>
    </aside>
  );
}

function MetricCard({ label, value, sub, accent }) {
  return (
    <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.3rem 1.4rem", position: "relative", overflow: "hidden" }}>
      <div style={{ width: 3, height: 36, background: accent, borderRadius: 2, position: "absolute", left: 0, top: "50%", transform: "translateY(-50%)" }} />
      <div style={{ fontSize: 12, color: "#8899aa", fontWeight: 500, letterSpacing: 0.5, textTransform: "uppercase", marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 26, fontWeight: 700, color: "#0d1f3c", lineHeight: 1 }}>{value}</div>
      {sub && <div style={{ fontSize: 12, color: "#8899aa", marginTop: 5 }}>{sub}</div>}
    </div>
  );
}

function Dashboard({ accounts, transactions, networkBanks }) {
  const totalBalance = accounts.reduce((a, b) => a + (b.balance || 0), 0);
  const todayTx      = transactions.filter(t => { const d = t.createdAt?.toDate ? t.createdAt.toDate() : new Date(t.createdAt || 0); return Date.now() - d.getTime() < 86400000; });
  const pendingCount = transactions.filter(t => t.status === "pending").length;
  const activeBanks  = networkBanks.filter(b => b.isActive).length;
  const offlineBanks = networkBanks.filter(b => !b.isActive).length;
  const maxBalance   = Math.max(...accounts.map(a => a.balance || 0), 1);

  return (
    <div>
      <div style={{ marginBottom: "2rem" }}>
        <h1 style={{ fontSize: 26, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>Good morning</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Here's what's happening with {BANK_NAME} today.</p>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 14, marginBottom: 28 }}>
        <MetricCard label="Total Assets"      value={fmt(totalBalance)}       sub={`across ${accounts.length} accounts`} accent="#4f8ef7" />
        <MetricCard label="Network Banks"     value={`${activeBanks} active`} sub={`${offlineBanks} offline`}           accent="#22c55e" />
        <MetricCard label="Today's Transfers" value={todayTx.length}          sub="transactions"                        accent="#9b6ef3" />
        <MetricCard label="Pending"           value={pendingCount}            sub="awaiting settlement"                 accent="#f59e0b" />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1.6fr 1fr", gap: 16 }}>
        <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.4rem" }}>
          <div style={{ fontWeight: 600, color: "#0d1f3c", fontSize: 14, marginBottom: 16 }}>Recent Activity</div>
          {transactions.slice(0, 4).map(tx => (
            <div key={tx.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: "1px solid #f5f6fa" }}>
              <div style={{ width: 36, height: 36, borderRadius: 10, flexShrink: 0, background: tx.direction === "credit" ? "#e8f8f0" : "#fef2f2", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16 }}>
                {tx.direction === "credit" ? "↙" : "↗"}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 500, color: "#0d1f3c" }}>{tx.accountName || tx.toAccountId || "—"}</div>
                <div style={{ fontSize: 11, color: "#aab" }}>{tx.direction === "credit" ? `From ${tx.fromBankId}` : `To ${tx.toBankId}`} · {tx.mode?.toUpperCase()} · {fmtTime(tx.createdAt)}</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontWeight: 600, fontSize: 13, color: tx.direction === "credit" ? "#15803d" : "#dc2626" }}>
                  {tx.direction === "credit" ? "+" : "-"}{fmt(tx.amount)}
                </div>
                <StatusBadge status={tx.status} />
              </div>
            </div>
          ))}
          {transactions.length === 0 && <div style={{ color: "#aab", fontSize: 13, textAlign: "center", padding: "1rem 0" }}>No transactions yet.</div>}
        </div>
        <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.4rem" }}>
          <div style={{ fontWeight: 600, color: "#0d1f3c", fontSize: 14, marginBottom: 16 }}>Accounts</div>
          {accounts.map(acc => (
            <div key={acc.id} style={{ padding: "12px 0", borderBottom: "1px solid #f5f6fa" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 500, color: "#0d1f3c" }}>{acc.name}</div>
                  <div style={{ fontSize: 11, color: "#aab", marginTop: 2 }}>{acc.accountType || acc.type} · ••••{acc.accountNumber?.slice(-4)}</div>
                </div>
                <div style={{ fontWeight: 700, color: "#0d1f3c", fontSize: 14 }}>{fmt(acc.balance)}</div>
              </div>
              <div style={{ marginTop: 8, height: 3, borderRadius: 2, background: "#f0f2f7", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${Math.min((acc.balance / maxBalance) * 100, 100)}%`, background: "linear-gradient(90deg, #4f8ef7, #9b6ef3)", borderRadius: 2 }} />
              </div>
            </div>
          ))}
          {accounts.length === 0 && <div style={{ color: "#aab", fontSize: 13, textAlign: "center", padding: "1rem 0" }}>No accounts found.</div>}
        </div>
      </div>
    </div>
  );
}

function Accounts({ accounts }) {
  return (
    <div>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>Accounts</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Customer accounts registered to {BANK_NAME}</p>
      </div>
      <div style={{ display: "grid", gap: 14 }}>
        {accounts.map(acc => (
          <div key={acc.id} style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.4rem 1.6rem", display: "flex", alignItems: "center", gap: 18 }}>
            <div style={{ width: 48, height: 48, borderRadius: 13, background: "linear-gradient(135deg, #e8f0fe, #d0e7ff)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, fontWeight: 700, color: "#4f8ef7" }}>
              {acc.name?.split(" ").map(n => n[0]).join("") || "?"}
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, color: "#0d1f3c", fontSize: 15 }}>{acc.name}</div>
              <div style={{ fontSize: 12, color: "#8899aa", marginTop: 3 }}>{acc.accountType || acc.type || "Savings"} · ••••{acc.accountNumber?.slice(-4)} · {IFSC}</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontWeight: 700, fontSize: 20, color: "#0d1f3c" }}>{fmt(acc.balance)}</div>
              <div style={{ fontSize: 11, color: "#8899aa", marginTop: 2 }}>Available Balance</div>
            </div>
            <div style={{ padding: "6px 14px", borderRadius: 8, background: "#f0f7ff", color: "#4f8ef7", fontSize: 12, fontWeight: 600, marginLeft: 8 }}>Active</div>
          </div>
        ))}
        {accounts.length === 0 && <div style={{ color: "#aab", fontSize: 14, textAlign: "center", padding: "2rem" }}>No accounts found in your private database.</div>}
      </div>
    </div>
  );
}

function Transfer({ accounts, networkBanks, setActive }) {
  const [form,    setForm]    = useState({ fromAccountId: "", toAccountId: "", toBankId: "", amount: "", mode: "imps" });
  const [phase,   setPhase]   = useState("form");
  const [txId,    setTxId]    = useState("");
  const [error,   setError]   = useState("");
  const [loading, setLoading] = useState(false);
  const [transferType, setTransferType] = useState("interbank"); // "intrabank" or "interbank"

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const selectedAccount = accounts.find(a => a.id === form.fromAccountId);
  const selectedBank    = networkBanks.find(b => b.bankId === form.toBankId);
  const selectedRecipientAccount = accounts.find(a => a.id === form.toAccountId); // For intrabank
  const amountPaise     = Math.round(parseFloat(form.amount || 0) * 100);

  // Intrabank transfer function
  const initiateIntrabankTransfer = async ({ fromAccountId, toAccountId, amountPaise }) => {
    const transferRef = doc(collection(privateDb, "transactions"));
    const transferId = transferRef.id;
    const fromRef = doc(privateDb, "accounts", fromAccountId);
    const toRef = doc(privateDb, "accounts", toAccountId);

    const toSnap = await getDoc(toRef);
    if (!toSnap.exists()) throw new Error("Recipient account not found.");

    const toAccountData = toSnap.data();

    await runTransaction(privateDb, async (txn) => {
      const fromSnap = await txn.get(fromRef);
      if (!fromSnap.exists()) throw new Error("Account not found.");
      if (fromSnap.data().balance < amountPaise) throw new Error("Insufficient balance.");
      
      txn.update(fromRef, { balance: fromSnap.data().balance - amountPaise, updatedAt: serverTimestamp() });
      txn.update(toRef, { balance: toAccountData.balance + amountPaise, updatedAt: serverTimestamp() });
      txn.set(transferRef, {
        transactionId: transferId,
        direction: "debit",
        fromAccountId,
        toAccountId,
        fromBankId: BANK_ID,
        toBankId: BANK_ID,
        accountName: fromSnap.data().name || "",
        recipientName: toAccountData.name || "",
        amount: amountPaise,
        currency: "INR",
        status: "completed",
        mode: "internal",
        type: "intrabank",
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp(),
      });
    });

    return transferId;
  };

  const handleSubmit = () => {
    setError("");
    if (transferType === "intrabank") {
      if (!form.fromAccountId || !form.toAccountId || !form.amount) return;
      if (form.fromAccountId === form.toAccountId) { setError("Cannot transfer to the same account."); return; }
      if (amountPaise <= 0) { setError("Enter a valid amount."); return; }
      if (amountPaise > (selectedAccount?.balance || 0)) { setError("Insufficient balance."); return; }
    } else {
      if (!form.fromAccountId || !form.toAccountId || !form.toBankId || !form.amount) return;
      if (amountPaise <= 0) { setError("Enter a valid amount."); return; }
      if (amountPaise > (selectedAccount?.balance || 0)) { setError("Insufficient balance."); return; }
    }
    setPhase("confirm");
  };

  const handleConfirm = async () => {
    setLoading(true); setError("");
    try {
      let id;
      if (transferType === "intrabank") {
        id = await initiateIntrabankTransfer({ fromAccountId: form.fromAccountId, toAccountId: form.toAccountId, amountPaise });
      } else {
        id = await initiateInterbankTransfer({ fromAccountId: form.fromAccountId, toAccountId: form.toAccountId, toBankId: form.toBankId, amountPaise, mode: form.mode });
      }
      setTxId(id); setPhase("success");
    } catch (err) { setError(err.message); setPhase("form"); }
    finally { setLoading(false); }
  };

  const inp = { width: "100%", padding: "10px 13px", borderRadius: 9, border: "1px solid #e0e4ef", fontSize: 14, color: "#0d1f3c", outline: "none", boxSizing: "border-box", background: "#fff" };
  const lbl = { fontSize: 12, fontWeight: 600, color: "#6b7a9e", letterSpacing: 0.5, textTransform: "uppercase", display: "block", marginBottom: 7 };

  if (phase === "success") return (
    <div style={{ maxWidth: 480, margin: "2rem auto", textAlign: "center" }}>
      <div style={{ width: 72, height: 72, borderRadius: "50%", background: "#e8f8f0", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 1.5rem", fontSize: 32 }}>✓</div>
      <h2 style={{ fontWeight: 700, color: "#0d1f3c", fontSize: 22, margin: "0 0 8px" }}>Transfer Completed</h2>
      <p style={{ color: "#8899aa", fontSize: 14, margin: "0 0 1.5rem" }}>
        {transferType === "intrabank" ? "Successfully transferred between your accounts." : "Submitted to the BMS Hub. The destination bank will process it shortly."}
      </p>
      <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.2rem 1.5rem", textAlign: "left", marginBottom: 20 }}>
        {transferType === "intrabank" ? (
          <>
            {[["Transfer ID", txId], ["From", selectedAccount?.name], ["To", selectedRecipientAccount?.name], ["Amount", fmt(amountPaise)], ["Status", "Completed"]].map(([k, v]) => (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "7px 0", borderBottom: "1px solid #f5f6fa", fontSize: 13 }}>
                <span style={{ color: "#8899aa" }}>{k}</span>
                <span style={{ fontWeight: 500, color: "#0d1f3c", wordBreak: "break-all", maxWidth: 260, textAlign: "right" }}>{v}</span>
              </div>
            ))}
          </>
        ) : (
          <>
            {[["Transfer ID", txId], ["Amount", fmt(amountPaise)], ["Destination", selectedBank?.bankName], ["Mode", form.mode.toUpperCase()], ["Status", "Pending — awaiting destination bank"]].map(([k, v]) => (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "7px 0", borderBottom: "1px solid #f5f6fa", fontSize: 13 }}>
                <span style={{ color: "#8899aa" }}>{k}</span>
                <span style={{ fontWeight: 500, color: "#0d1f3c", wordBreak: "break-all", maxWidth: 260, textAlign: "right" }}>{v}</span>
              </div>
            ))}
          </>
        )}
      </div>
      <button onClick={() => { setPhase("form"); setForm({ fromAccountId: "", toAccountId: "", toBankId: "", amount: "", mode: "imps" }); }}
        style={{ background: "#4f8ef7", color: "#fff", border: "none", borderRadius: 10, padding: "11px 28px", fontWeight: 600, fontSize: 14, cursor: "pointer" }}>
        New Transfer
      </button>
    </div>
  );

  if (phase === "confirm") return (
    <div style={{ maxWidth: 480, margin: "0 auto" }}>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>Confirm Transfer</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Review before proceeding. {transferType === "intrabank" ? "Transfer is completed instantly." : "Sender balance is deducted immediately."}</p>
      </div>
      <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.4rem" }}>
        <div style={{ textAlign: "center", padding: "1rem 0 1.4rem", borderBottom: "1px solid #f5f6fa", marginBottom: 16 }}>
          <div style={{ fontSize: 36, fontWeight: 700, color: "#0d1f3c" }}>{fmt(amountPaise)}</div>
          <div style={{ fontSize: 13, color: "#8899aa", marginTop: 4 }}>
            {transferType === "intrabank" ? "Internal Transfer" : form.mode.toUpperCase() + " Transfer"}
          </div>
        </div>
        {transferType === "intrabank" ? (
          <>
            {[["From", `${selectedAccount?.name} (••••${selectedAccount?.accountNumber?.slice(-4)})`], ["To", `${selectedRecipientAccount?.name} (••••${selectedRecipientAccount?.accountNumber?.slice(-4)})`], ["Bank", BANK_NAME], ["Network", "Internal"]].map(([k, v]) => (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid #f5f6fa", fontSize: 13 }}>
                <span style={{ color: "#8899aa" }}>{k}</span>
                <span style={{ fontWeight: 500, color: "#0d1f3c", maxWidth: 220, textAlign: "right" }}>{v}</span>
              </div>
            ))}
          </>
        ) : (
          <>
            {[["From", `${selectedAccount?.name} (••••${selectedAccount?.accountNumber?.slice(-4)})`], ["To Account #", form.toAccountId], ["Destination Bank", `${selectedBank?.bankName} (${form.toBankId})`], ["Network", "BMS Interbank Hub"]].map(([k, v]) => (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid #f5f6fa", fontSize: 13 }}>
                <span style={{ color: "#8899aa" }}>{k}</span>
                <span style={{ fontWeight: 500, color: "#0d1f3c", maxWidth: 220, textAlign: "right" }}>{v}</span>
              </div>
            ))}
          </>
        )}
      </div>
      {error && <div style={{ marginTop: 12, background: "#fdecea", color: "#c0392b", borderRadius: 9, padding: "10px 14px", fontSize: 13 }}>{error}</div>}
      <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
        <button onClick={() => setPhase("form")} disabled={loading} style={{ flex: 1, padding: "11px", borderRadius: 10, border: "1px solid #e0e4ef", background: "#fff", color: "#0d1f3c", fontWeight: 600, cursor: "pointer", fontSize: 14 }}>Back</button>
        <button onClick={handleConfirm} disabled={loading} style={{ flex: 2, padding: "11px", borderRadius: 10, border: "none", background: loading ? "#a0c4fb" : "#4f8ef7", color: "#fff", fontWeight: 600, cursor: "pointer", fontSize: 14 }}>
          {loading ? "Processing…" : "Confirm & Send"}
        </button>
      </div>
    </div>
  );

  return (
    <div style={{ maxWidth: 520 }}>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>Transfer Funds</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Send money between your accounts or to other banks.</p>
      </div>

      {/* Transfer Type Toggle */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 20 }}>
        <button onClick={() => { setTransferType("intrabank"); setForm({ ...form, toBankId: "" }); }} style={{
          padding: "12px", borderRadius: 10, cursor: "pointer", fontWeight: 600, fontSize: 14,
          border: transferType === "intrabank" ? "2px solid #4f8ef7" : "1px solid #e0e4ef",
          background: transferType === "intrabank" ? "#eef4ff" : "#fff",
          color: transferType === "intrabank" ? "#4f8ef7" : "#6b7a9e",
        }}>Internal Transfer</button>
        <button onClick={() => setTransferType("interbank")} style={{
          padding: "12px", borderRadius: 10, cursor: "pointer", fontWeight: 600, fontSize: 14,
          border: transferType === "interbank" ? "2px solid #4f8ef7" : "1px solid #e0e4ef",
          background: transferType === "interbank" ? "#eef4ff" : "#fff",
          color: transferType === "interbank" ? "#4f8ef7" : "#6b7a9e",
        }}>Interbank Transfer</button>
      </div>

      {accounts.length === 0 && (
        <div style={{ background: "#fffbea", border: "1px solid #fde68a", borderRadius: 14, padding: "1.5rem", marginBottom: 20, textAlign: "center" }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: "#92400e", marginBottom: 8 }}>No Accounts Found</div>
          <p style={{ color: "#92400e", fontSize: 14, margin: "0 0 1rem" }}>You need to create at least one account before you can transfer funds.</p>
          <button onClick={() => setActive("create")}
            style={{ background: "#f59e0b", color: "#fff", border: "none", borderRadius: 8, padding: "10px 20px", fontWeight: 600, cursor: "pointer", fontSize: 13 }}>
            Create Account Now
          </button>
        </div>
      )}

      <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.5rem" }}>
        <div style={{ marginBottom: 18 }}>
          <label style={lbl}>From Account</label>
          <select style={inp} value={form.fromAccountId} onChange={e => set("fromAccountId", e.target.value)} disabled={accounts.length === 0}>
            <option value="">{accounts.length === 0 ? "No accounts available" : "Select account"}</option>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.name} · ••••{a.accountNumber?.slice(-4)} · {fmt(a.balance)}</option>)}
          </select>
        </div>

        {transferType === "interbank" ? (
          <>
            <div style={{ marginBottom: 18 }}>
              <label style={lbl}>Destination Bank</label>
              <select style={inp} value={form.toBankId} onChange={e => set("toBankId", e.target.value)}>
                <option value="">Select bank</option>
                {networkBanks.filter(b => b.isActive && b.bankId !== BANK_ID).map(b => <option key={b.bankId} value={b.bankId}>{b.bankName} ({b.bankId})</option>)}
              </select>
            </div>
            <div style={{ marginBottom: 18 }}>
              <label style={lbl}>Recipient Account Number</label>
              <input style={inp} type="text" placeholder="Full account number" value={form.toAccountId} onChange={e => set("toAccountId", e.target.value)} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 22 }}>
              <div>
                <label style={lbl}>Amount (₹)</label>
                <input style={inp} type="number" placeholder="0" value={form.amount} onChange={e => set("amount", e.target.value)} min="1" />
              </div>
              <div>
                <label style={lbl}>Mode</label>
                <select style={inp} value={form.mode} onChange={e => set("mode", e.target.value)}>
                  <option value="imps">IMPS — Instant</option>
                  <option value="neft">NEFT — Batch</option>
                </select>
              </div>
            </div>
          </>
        ) : (
          <>
            <div style={{ marginBottom: 18 }}>
              <label style={lbl}>To Account</label>
              <select style={inp} value={form.toAccountId} onChange={e => set("toAccountId", e.target.value)}>
                <option value="">Select recipient account</option>
                {accounts.filter(a => a.id !== form.fromAccountId).map(a => <option key={a.id} value={a.id}>{a.name} · ••••{a.accountNumber?.slice(-4)} · {fmt(a.balance)}</option>)}
              </select>
            </div>
            <div style={{ marginBottom: 22 }}>
              <label style={lbl}>Amount (₹)</label>
              <input style={inp} type="number" placeholder="0" value={form.amount} onChange={e => set("amount", e.target.value)} min="1" />
            </div>
          </>
        )}

        {form.fromAccountId && form.amount && (
          <div style={{ background: "#f7f9ff", borderRadius: 9, padding: "10px 14px", marginBottom: 18, fontSize: 12, color: "#6b7a9e", display: "flex", justifyContent: "space-between" }}>
            <span>Available: <strong style={{ color: "#0d1f3c" }}>{fmt(selectedAccount?.balance || 0)}</strong></span>
            <span>After: <strong style={{ color: amountPaise > (selectedAccount?.balance || 0) ? "#dc2626" : "#15803d" }}>{fmt((selectedAccount?.balance || 0) - amountPaise)}</strong></span>
          </div>
        )}
        {error && <div style={{ marginBottom: 14, background: "#fdecea", color: "#c0392b", borderRadius: 9, padding: "10px 14px", fontSize: 13 }}>{error}</div>}
        
        {transferType === "intrabank" ? (
          <button onClick={handleSubmit} disabled={!form.fromAccountId || !form.toAccountId || !form.amount || accounts.length === 0}
            style={{ width: "100%", padding: "12px", borderRadius: 10, border: "none", background: (!form.fromAccountId || !form.toAccountId || !form.amount || accounts.length === 0) ? "#e0e4ef" : "#4f8ef7", color: (!form.fromAccountId || !form.toAccountId || !form.amount || accounts.length === 0) ? "#aab" : "#fff", fontWeight: 700, fontSize: 15, cursor: "pointer", letterSpacing: 0.3 }}>
            Review Transfer →
          </button>
        ) : (
          <button onClick={handleSubmit} disabled={!form.fromAccountId || !form.toAccountId || !form.toBankId || !form.amount || accounts.length === 0}
            style={{ width: "100%", padding: "12px", borderRadius: 10, border: "none", background: (!form.fromAccountId || !form.toAccountId || !form.toBankId || !form.amount || accounts.length === 0) ? "#e0e4ef" : "#4f8ef7", color: (!form.fromAccountId || !form.toAccountId || !form.toBankId || !form.amount || accounts.length === 0) ? "#aab" : "#fff", fontWeight: 700, fontSize: 15, cursor: "pointer", letterSpacing: 0.3 }}>
            Review Transfer →
          </button>
        )}
      </div>
      <div style={{ marginTop: 14, background: "#fffbea", border: "1px solid #fde68a", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "#92400e" }}>
        ⚠ {transferType === "intrabank" ? "Internal transfers are completed instantly within your bank." : "Amounts are submitted in paise to the BMS Hub. Full account numbers are never stored in the shared network."}
      </div>
    </div>
  );
}

function History({ transactions }) {
  const [filter, setFilter] = useState("all");
  const filtered = filter === "all" ? transactions : transactions.filter(t => t.status === filter);

  return (
    <div>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>Transaction History</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>All interbank transfers for {BANK_NAME}</p>
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
        {["all", "completed", "pending", "failed"].map(f => (
          <button key={f} onClick={() => setFilter(f)} style={{ padding: "7px 16px", borderRadius: 8, border: "1px solid", borderColor: filter === f ? "#4f8ef7" : "#e0e4ef", background: filter === f ? "#eef4ff" : "#fff", color: filter === f ? "#4f8ef7" : "#6b7a9e", fontWeight: filter === f ? 600 : 400, fontSize: 13, cursor: "pointer", textTransform: "capitalize" }}>{f}</button>
        ))}
      </div>
      <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, overflow: "hidden" }}>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr", padding: "10px 16px", background: "#f8f9fc", borderBottom: "1px solid #f0f2f7", fontSize: 11, fontWeight: 600, color: "#8899aa", letterSpacing: 0.7, textTransform: "uppercase" }}>
          <span>Transfer</span><span>Amount</span><span>Mode</span><span>Date</span><span>Status</span>
        </div>
        {filtered.map(tx => (
          <div key={tx.id} style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr", padding: "13px 16px", borderBottom: "1px solid #f5f6fa", alignItems: "center" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 16, color: tx.direction === "credit" ? "#15803d" : "#dc2626" }}>{tx.direction === "credit" ? "↙" : "↗"}</span>
              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: "#0d1f3c" }}>{tx.accountName || tx.toAccountId || "—"}</div>
                <div style={{ fontSize: 11, color: "#aab" }}>{tx.direction === "credit" ? `From ${tx.fromBankId}` : `To ${tx.toBankId}`} · {(tx.transactionId || tx.id)?.slice(0, 10)}</div>
              </div>
            </div>
            <div style={{ fontWeight: 600, fontSize: 13, color: tx.direction === "credit" ? "#15803d" : "#dc2626" }}>{tx.direction === "credit" ? "+" : "-"}{fmt(tx.amount)}</div>
            <div style={{ fontSize: 12, color: "#6b7a9e", fontFamily: "monospace", fontWeight: 600 }}>{tx.mode?.toUpperCase()}</div>
            <div style={{ fontSize: 12, color: "#8899aa" }}>{fmtTime(tx.createdAt)}</div>
            <div><StatusBadge status={tx.status} /></div>
          </div>
        ))}
        {filtered.length === 0 && <div style={{ padding: "2rem", textAlign: "center", color: "#8899aa", fontSize: 14 }}>No transactions found.</div>}
      </div>
    </div>
  );
}

// ── Account Number Generator ──────────────────────────────────────────────────
// Format: first 4 digits from IFSC prefix + 8 random digits = 12 digit number
const generateAccountNumber = () => {
  const ifscPart  = (IFSC || "BANK").replace(/[^A-Z0-9]/gi, "").slice(0, 4).toUpperCase();
  const charMap   = { A:2,B:3,C:4,D:5,E:6,F:7,G:8,H:9,I:1,J:2,K:3,L:4,M:5,N:6,O:7,P:8,Q:9,R:1,S:2,T:3,U:4,V:5,W:6,X:7,Y:8,Z:9 };
  const numPrefix = ifscPart.split("").map(c => isNaN(c) ? (charMap[c] || 1) : c).join("").slice(0, 4);
  const random8   = Math.floor(10000000 + Math.random() * 90000000).toString();
  return numPrefix + random8; // 12 digits total
};

function CreateAccount() {
  const [form,    setForm]    = useState({ name: "", accountType: "Savings", initialDeposit: "" });
  const [phase,   setPhase]   = useState("form"); // form | success
  const [created, setCreated] = useState(null);
  const [error,   setError]   = useState("");
  const [loading, setLoading] = useState(false);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const handleCreate = async () => {
    setError(""); setLoading(true);
    if (!form.name.trim())          { setError("Name is required.");              setLoading(false); return; }
    if (!form.initialDeposit)       { setError("Initial deposit is required.");   setLoading(false); return; }
    const depositPaise = Math.round(parseFloat(form.initialDeposit) * 100);
    if (depositPaise < 100)         { setError("Minimum deposit is ₹1.");         setLoading(false); return; }

    const accountNumber = generateAccountNumber();

    try {
      const { collection: col, addDoc, serverTimestamp: st } = await import("firebase/firestore");
      const newDoc = await addDoc(col(privateDb, "accounts"), {
        name:          form.name.trim(),
        accountNumber,
        accountType:   form.accountType,
        balance:       depositPaise,
        bankId:        BANK_ID,
        ifscCode:      IFSC,
        isActive:      true,
        createdAt:     st(),
        updatedAt:     st(),
      });

      // Also write an opening transaction record
      await addDoc(col(privateDb, "transactions"), {
        transactionId: newDoc.id + "_open",
        direction:     "credit",
        fromBankId:    BANK_ID,
        toBankId:      BANK_ID,
        toAccountId:   newDoc.id,
        accountName:   form.name.trim(),
        amount:        depositPaise,
        currency:      "INR",
        status:        "completed",
        mode:          "internal",
        note:          "Account opening deposit",
        createdAt:     st(),
        completedAt:   st(),
      });

      setCreated({ id: newDoc.id, name: form.name.trim(), accountNumber, accountType: form.accountType, balance: depositPaise });
      setPhase("success");
    } catch (err) {
      setError("Failed to create account: " + err.message);
    } finally {
      setLoading(false);
    }
  };

  const inp = { width: "100%", padding: "10px 13px", borderRadius: 9, border: "1px solid #e0e4ef", fontSize: 14, color: "#0d1f3c", outline: "none", boxSizing: "border-box", background: "#fff" };
  const lbl = { fontSize: 12, fontWeight: 600, color: "#6b7a9e", letterSpacing: 0.5, textTransform: "uppercase", display: "block", marginBottom: 7 };

  if (phase === "success" && created) return (
    <div style={{ maxWidth: 500, margin: "2rem auto" }}>
      <div style={{ textAlign: "center", marginBottom: 28 }}>
        <div style={{ width: 72, height: 72, borderRadius: "50%", background: "linear-gradient(135deg, #4f8ef7, #9b6ef3)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 1rem", fontSize: 30 }}>✓</div>
        <h2 style={{ fontWeight: 700, color: "#0d1f3c", fontSize: 22, margin: "0 0 6px" }}>Account Created!</h2>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Share the account number with the customer.</p>
      </div>

      {/* Account Card */}
      <div style={{ background: "linear-gradient(135deg, #0a0f1e 60%, #1a2540)", borderRadius: 18, padding: "1.8rem 2rem", marginBottom: 20, position: "relative", overflow: "hidden" }}>
        <div style={{ position: "absolute", right: -20, top: -20, width: 120, height: 120, borderRadius: "50%", background: "rgba(79,142,247,0.1)" }} />
        <div style={{ position: "absolute", right: 30, bottom: -30, width: 80, height: 80, borderRadius: "50%", background: "rgba(155,110,243,0.1)" }} />
        <div style={{ fontSize: 11, color: "#6b7a9e", letterSpacing: 1, textTransform: "uppercase", marginBottom: 20 }}>{BANK_NAME} · {IFSC}</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: "#fff", letterSpacing: 3, marginBottom: 6, fontFamily: "monospace" }}>
          {created.accountNumber.match(/.{1,4}/g).join(" ")}
        </div>
        <div style={{ fontSize: 12, color: "#6b7a9e", marginBottom: 20 }}>Account Number</div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end" }}>
          <div>
            <div style={{ fontSize: 11, color: "#6b7a9e", marginBottom: 3 }}>Account Holder</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "#fff" }}>{created.name}</div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 11, color: "#6b7a9e", marginBottom: 3 }}>Opening Balance</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#4ade80" }}>{fmt(created.balance)}</div>
          </div>
        </div>
        <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid rgba(255,255,255,0.07)", display: "flex", justifyContent: "space-between" }}>
          <span style={{ fontSize: 12, color: "#6b7a9e" }}>{created.accountType} Account</span>
          <span style={{ fontSize: 12, color: "#22c55e", fontWeight: 600 }}>● Active</span>
        </div>
      </div>

      <div style={{ background: "#f8f9fc", border: "1px solid #f0f2f7", borderRadius: 12, padding: "1rem 1.2rem", marginBottom: 20, fontSize: 12, color: "#6b7a9e" }}>
        ℹ This account is now live in your private database and will appear in the Transfer dropdown immediately.
      </div>

      <button onClick={() => { setPhase("form"); setForm({ name: "", accountType: "Savings", initialDeposit: "" }); setCreated(null); }}
        style={{ width: "100%", padding: "12px", borderRadius: 10, border: "none", background: "#4f8ef7", color: "#fff", fontWeight: 700, fontSize: 15, cursor: "pointer" }}>
        Create Another Account
      </button>
    </div>
  );

  return (
    <div style={{ maxWidth: 500 }}>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>New Account</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Create a customer account. Account number is auto-generated.</p>
      </div>

      <div style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.6rem" }}>
        <div style={{ marginBottom: 18 }}>
          <label style={lbl}>Full Name</label>
          <input style={inp} type="text" placeholder="e.g. Priya Sharma" value={form.name} onChange={e => set("name", e.target.value)} />
        </div>

        <div style={{ marginBottom: 18 }}>
          <label style={lbl}>Account Type</label>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {["Savings", "Current"].map(t => (
              <button key={t} onClick={() => set("accountType", t)} style={{
                padding: "10px", borderRadius: 9, cursor: "pointer", fontWeight: 600, fontSize: 13,
                border: form.accountType === t ? "2px solid #4f8ef7" : "1px solid #e0e4ef",
                background: form.accountType === t ? "#eef4ff" : "#fff",
                color: form.accountType === t ? "#4f8ef7" : "#6b7a9e",
              }}>{t}</button>
            ))}
          </div>
        </div>

        <div style={{ marginBottom: 22 }}>
          <label style={lbl}>Initial Deposit (₹)</label>
          <input style={inp} type="number" placeholder="e.g. 1000" value={form.initialDeposit} onChange={e => set("initialDeposit", e.target.value)} min="1" />
          <div style={{ fontSize: 11, color: "#aab", marginTop: 5 }}>Minimum ₹1</div>
        </div>

        {/* Preview of what account number will look like */}
        <div style={{ background: "#f7f9ff", border: "1px dashed #c7d7f5", borderRadius: 10, padding: "12px 14px", marginBottom: 20 }}>
          <div style={{ fontSize: 11, color: "#6b7a9e", marginBottom: 4, letterSpacing: 0.5, textTransform: "uppercase" }}>Account Number Format</div>
          <div style={{ fontFamily: "monospace", fontSize: 16, fontWeight: 700, color: "#4f8ef7", letterSpacing: 2 }}>
            {(IFSC || "BANK").slice(0,4).split("").map(c => isNaN(c) ? ({A:2,B:3,C:4,D:5,E:6,F:7,G:8,H:9,I:1,J:2,K:3,L:4,M:5,N:6,O:7,P:8,Q:9,R:1,S:2,T:3,U:4,V:5,W:6,X:7,Y:8,Z:9}[c]||1) : c).join("").slice(0,4)}XXXXXXXX
          </div>
          <div style={{ fontSize: 11, color: "#aab", marginTop: 4 }}>12 digits · Bank prefix + 8 random digits</div>
        </div>

        {error && <div style={{ marginBottom: 16, background: "#fdecea", color: "#c0392b", borderRadius: 9, padding: "10px 14px", fontSize: 13 }}>{error}</div>}

        <button onClick={handleCreate} disabled={loading || !form.name.trim() || !form.initialDeposit}
          style={{
            width: "100%", padding: "12px", borderRadius: 10, border: "none", fontWeight: 700, fontSize: 15, cursor: "pointer", letterSpacing: 0.3,
            background: (loading || !form.name.trim() || !form.initialDeposit) ? "#e0e4ef" : "linear-gradient(135deg, #4f8ef7, #9b6ef3)",
            color: (loading || !form.name.trim() || !form.initialDeposit) ? "#aab" : "#fff",
          }}>
          {loading ? "Creating…" : "Create Account"}
        </button>
      </div>
    </div>
  );
}

function Network({ networkBanks, hubConnected }) {
  const myBank = { 
    bankId: BANK_ID, 
    bankName: BANK_NAME || "Your Bank", 
    ifscPrefix: IFSC?.slice(0, 4) || "XXXX", 
    isActive: true, 
    isSelf: true 
  };
  
  const allBanks = [
    myBank,
    ...networkBanks.filter(b => b.bankId !== BANK_ID),
  ];

  return (
    <div>
      <div style={{ marginBottom: "1.8rem" }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: "#0d1f3c", margin: "0 0 4px" }}>BMS Network</h1>
        <p style={{ color: "#8899aa", fontSize: 14, margin: 0 }}>Banks registered in the interbank hub</p>
      </div>
      <div style={{ background: "#0a0f1e", borderRadius: 14, padding: "1.4rem", marginBottom: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontSize: 12, color: "#6b7a9e", letterSpacing: 0.8, textTransform: "uppercase", marginBottom: 4 }}>Hub Connection</div>
            <div style={{ fontSize: 15, color: "#fff", fontWeight: 600 }}>{import.meta.env.VITE_HUB_AUTH_DOMAIN}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: hubConnected ? "#22c55e" : "#f59e0b", boxShadow: hubConnected ? "0 0 8px #22c55e" : "0 0 8px #f59e0b", display: "inline-block" }}></span>
            <span style={{ color: hubConnected ? "#22c55e" : "#f59e0b", fontWeight: 600, fontSize: 13 }}>{hubConnected ? "Connected" : "Connecting…"}</span>
          </div>
        </div>
        <div style={{ marginTop: 12, display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
          {[["Hub Auth", hubConnected ? "Signed in" : "Pending"], ["Incoming Listener", hubConnected ? "Active" : "Waiting"], ["Status Listener", hubConnected ? "Active" : "Waiting"]].map(([k, v]) => (
            <div key={k} style={{ background: "rgba(255,255,255,0.05)", borderRadius: 8, padding: "8px 12px" }}>
              <div style={{ fontSize: 11, color: "#6b7a9e" }}>{k}</div>
              <div style={{ fontSize: 12, color: hubConnected ? "#4ade80" : "#f59e0b", fontWeight: 600 }}>{v}</div>
            </div>
          ))}
        </div>
      </div>
      <div style={{ display: "grid", gap: 12 }}>
        <div style={{ background: "linear-gradient(135deg, #eef4ff 0%, #f5efff 100%)", border: "2px solid #4f8ef7", borderRadius: 14, padding: "1.2rem 1.5rem", display: "flex", alignItems: "center", gap: 16 }}>
          <div style={{ width: 44, height: 44, borderRadius: 12, background: "linear-gradient(135deg, #4f8ef7, #9b6ef3)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, fontWeight: 700, color: "#fff" }}>
            {myBank.bankName?.[0]}
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontWeight: 700, color: "#0d1f3c", fontSize: 16 }}>{myBank.bankName}</span>
              <span style={{ fontSize: 10, background: "#4f8ef7", color: "#fff", padding: "3px 10px", borderRadius: 20, fontWeight: 700, letterSpacing: 0.5 }}>YOUR BANK</span>
            </div>
            <div style={{ fontSize: 12, color: "#8899aa", marginTop: 2 }}>{myBank.bankId} · IFSC: {myBank.ifscPrefix}0001</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#22c55e", display: "inline-block", boxShadow: "0 0 8px #22c55e" }}></span>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#15803d" }}>Active</span>
          </div>
        </div>

        {networkBanks.length > 0 && (
          <>
            <div style={{ marginTop: 8, fontSize: 12, fontWeight: 600, color: "#8899aa", textTransform: "uppercase", letterSpacing: 0.5 }}>Other Banks in Network</div>
            {networkBanks.filter(b => b.bankId !== BANK_ID).map(bank => (
              <div key={bank.bankId} style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.2rem 1.5rem", display: "flex", alignItems: "center", gap: 16 }}>
                <div style={{ width: 44, height: 44, borderRadius: 12, background: bank.isActive ? "#f0f7ff" : "#f8f8f8", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, fontWeight: 700, color: bank.isActive ? "#4f8ef7" : "#aab" }}>
                  {bank.bankName?.[0]}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, color: "#0d1f3c", fontSize: 15 }}>{bank.bankName}</div>
                  <div style={{ fontSize: 12, color: "#8899aa", marginTop: 2 }}>{bank.bankId} · IFSC: {bank.ifscPrefix}0001</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ width: 7, height: 7, borderRadius: "50%", background: bank.isActive ? "#22c55e" : "#e5e7eb", display: "inline-block" }}></span>
                  <span style={{ fontSize: 12, fontWeight: 500, color: bank.isActive ? "#15803d" : "#9ca3af" }}>{bank.isActive ? "Active" : "Offline"}</span>
                </div>
              </div>
            ))}
          </>
        )}
      </div>
      <div style={{ marginTop: 20, background: "#f8f9fc", border: "1px solid #f0f2f7", borderRadius: 14, padding: "1.2rem 1.5rem" }}>
        <div style={{ fontWeight: 600, color: "#0d1f3c", fontSize: 13, marginBottom: 10 }}>Hub Schema Reference</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
          {[{ col: "interbank_transfers", desc: "All transfer messages" }, { col: "banks", desc: "Bank registry" }, { col: "public_accounts", desc: "Masked account routing" }].map(s => (
            <div key={s.col} style={{ background: "#fff", border: "1px solid #f0f2f7", borderRadius: 9, padding: "10px 12px" }}>
              <div style={{ fontFamily: "monospace", fontSize: 11, color: "#4f8ef7", fontWeight: 600 }}>{s.col}</div>
              <div style={{ fontSize: 11, color: "#8899aa", marginTop: 3 }}>{s.desc}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Root ──────────────────────────────────────────────────────────────────────
export default function App() {
  const [active,       setActive]       = useState("dashboard");
  const [accounts,     setAccounts]     = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [networkBanks, setNetworkBanks] = useState([]);
  const [hubConnected, setHubConnected] = useState(false);

  useEffect(() => {
    signInToHub().then(() => { setHubConnected(true); startListeners(); });
    return () => stopListeners();
  }, []);

  useEffect(() => {
    return onSnapshot(collection(privateDb, "accounts"),
      snap => setAccounts(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      err  => console.error("[ACCOUNTS]", err.message));
  }, []);

  useEffect(() => {
    return onSnapshot(collection(privateDb, "transactions"),
      snap => {
        setTransactions(
          snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
        );
      },
      err => console.error("[TRANSACTIONS]", err.message));
  }, []);

  useEffect(() => {
    return onSnapshot(collection(hubDb, "banks"),
      snap => setNetworkBanks(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      err  => console.error("[BANKS]", err.message));
  }, []);

  const pages     = { dashboard: Dashboard, accounts: Accounts, create: CreateAccount, transfer: Transfer, history: History, network: Network };
  const Page      = pages[active];
  const pageProps = { accounts, transactions, networkBanks, hubConnected, setActive };

  return (
    <div style={{ display: "flex", minHeight: "100vh", background: "#f4f6fc", fontFamily: "'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap');
        * { box-sizing: border-box; }
        select, input { font-family: inherit; }
        button { font-family: inherit; transition: opacity 0.15s, transform 0.1s; }
        button:hover:not(:disabled) { opacity: 0.9; }
        button:active:not(:disabled) { transform: scale(0.98); }
      `}</style>
      <Sidebar active={active} setActive={setActive} hubConnected={hubConnected} />
      <main style={{ marginLeft: 220, flex: 1, padding: "2.5rem 2.5rem 2.5rem 2.8rem", minHeight: "100vh" }}>
        <Page {...pageProps} />
      </main>
    </div>
  );
}