import { useEffect, useState } from 'react';
import { errorText, request } from './api.js';

export interface PairingRequest {
  id: string;
  run: string;
  graph: string;
  client: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * `mg master attach` asks to pair a plugin session as a run's master. The
 * request carries no code here: the operator types the code the CLI printed,
 * so approving needs the terminal in front of them (slice 9b).
 */
export function MasterPairing({ productId }: { productId: string }) {
  const [pending, setPending] = useState<PairingRequest[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      request<PairingRequest[]>(`/products/${productId}/pairings`)
        .then((list) => !cancelled && setPending(list))
        .catch(() => {
          /* Pairing is optional; the next poll retries. */
        });
    void load();
    const timer = setInterval(load, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [productId]);
  if (!pending.length) return null;
  return (
    <>
      {pending.map((pairing) => (
        <PairingBar
          key={pairing.id}
          productId={productId}
          pairing={pairing}
          onDone={() =>
            setPending((list) => list.filter((p) => p.id !== pairing.id))
          }
        />
      ))}
    </>
  );
}

export function PairingBar({
  productId,
  pairing,
  onDone,
}: {
  productId: string;
  pairing: PairingRequest;
  onDone: () => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function decide(decision: 'approve' | 'deny') {
    setBusy(true);
    setError('');
    try {
      await request(`/products/${productId}/pairings/${pairing.id}`, {
        decision,
        ...(decision === 'approve' ? { code } : {}),
      });
      onDone();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="pairing-bar"
      aria-label="Master pairing request"
      onSubmit={(event) => {
        event.preventDefault();
        void decide('approve');
      }}
    >
      <p>
        <strong>{pairing.client}</strong> asks to attach as master of run{' '}
        <code>{pairing.run}</code> ({pairing.graph}). Type the code that{' '}
        <code>mg master attach</code> printed.
      </p>
      <input
        aria-label="Pairing code"
        placeholder="ABC-DEF"
        value={code}
        maxLength={7}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setCode(event.target.value)}
      />
      <button type="submit" className="primary" disabled={busy || !code}>
        Approve
      </button>
      <button
        type="button"
        className="quiet"
        disabled={busy}
        onClick={() => void decide('deny')}
      >
        Deny
      </button>
      {error && (
        <span className="pairing-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}
