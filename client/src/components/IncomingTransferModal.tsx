import React, { useEffect, useState } from 'react';
import { ArrowDownLeft, KeyRound, ShieldCheck, X } from 'lucide-react';
import { Transfer } from '../types';

interface IncomingTransferModalProps {
  transfer: Transfer | null;
  queuedCount: number;
  onAccept: (id: string, passphrase?: string) => Promise<void>;
  onDecline: (id: string) => void;
}

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

/** Receiver-side prompt: nothing is stored until the user accepts. */
export const IncomingTransferModal: React.FC<IncomingTransferModalProps> = ({
  transfer,
  queuedCount,
  onAccept,
  onDecline
}) => {
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPassphrase('');
    setError('');
    setBusy(false);
  }, [transfer?.id]);

  if (!transfer) return null;

  const handleAccept = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onAccept(transfer.id, transfer.needsPassphrase ? passphrase : undefined);
    } catch (err: any) {
      setError(err?.message || 'Could not accept the file');
      setBusy(false);
    }
  };

  const sender = transfer.peerName || 'A nearby device';

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
      <form
        onSubmit={handleAccept}
        role="dialog"
        aria-modal="true"
        aria-labelledby="incoming-title"
        className="bg-white rounded-3xl shadow-2xl w-full max-w-md border border-slate-200 overflow-hidden"
      >
        <div className="px-6 pt-6 pb-4 flex items-start justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
              <ArrowDownLeft className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 id="incoming-title" className="font-black text-slate-900 text-base">Incoming file</h2>
              <p className="text-xs text-slate-500 truncate">
                {sender} wants to send you a file
                {queuedCount > 0 && ` (+${queuedCount} more waiting)`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onDecline(transfer.id)}
            aria-label="Decline"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 pb-5 space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
            <p className="font-bold text-sm text-slate-800 break-all">{transfer.fileName}</p>
            <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-2">
              <span>{formatSize(transfer.fileSize)}</span>
              {transfer.isEncrypted && (
                <span className="inline-flex items-center gap-1 text-blue-600 font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5" /> End-to-end encrypted
                </span>
              )}
            </p>
          </div>

          {transfer.needsPassphrase && (
            <label className="block">
              <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5 mb-1.5">
                <KeyRound className="w-3.5 h-3.5" /> Passphrase from the sender
              </span>
              <input
                type="password"
                autoFocus
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="Enter the shared passphrase"
              />
            </label>
          )}

          {error && <p className="text-xs font-semibold text-rose-600">{error}</p>}
        </div>

        <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onDecline(transfer.id)}
            className="px-4 py-2 rounded-xl text-sm font-bold text-slate-600 hover:bg-slate-200 cursor-pointer"
          >
            Decline
          </button>
          <button
            type="submit"
            disabled={busy || (transfer.needsPassphrase && passphrase.length === 0)}
            className="px-5 py-2 rounded-xl text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {busy ? 'Accepting…' : 'Accept'}
          </button>
        </div>
      </form>
    </div>
  );
};
