'use client';

import { useState } from 'react';
import Image from 'next/image';
import { Lock, Loader2 } from 'lucide-react';

/**
 * Où aller après la connexion. Seulement un chemin interne : un `next`
 * pointant vers un autre site (« //exemple.com ») est ignoré.
 */
function nextPath(): string {
  const next = new URLSearchParams(window.location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/home';
}

export default function LoginPage() {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });

      if (res.ok) {
        // Rechargement complet : le cookie doit accompagner toutes les
        // requêtes suivantes, y compris celles de la file des saisies.
        window.location.replace(nextPath());
        return;
      }

      const data = await res.json().catch(() => null);
      setError(data?.error ?? 'Connexion impossible');
      setCode('');
    } catch {
      setError('Pas de réseau. Réessayez dans un instant.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#0A1628] via-[#0d1f38] to-[#0A1628] flex items-center justify-center px-4 pt-safe-t pb-safe-b">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm bg-[rgba(0,191,255,0.04)] border border-[rgba(0,191,255,0.18)] rounded-2xl p-7 mobile:p-5"
      >
        <div className="flex flex-col items-center text-center mb-6">
          <div className="w-14 h-14 bg-gradient-to-br from-[#00BFFF] to-[#0088cc] rounded-2xl flex items-center justify-center shadow-[0_8px_24px_rgba(0,191,255,0.3)] mb-4">
            <Image src="/ecos.png" alt="ECOS" width={34} height={34} />
          </div>
          <h1 className="text-2xl font-extrabold text-[#F5F1E8] tracking-tight">ECOS Shoots</h1>
          <p className="text-sm text-[rgba(245,241,232,0.6)] mt-1">Accès réservé au coach</p>
        </div>

        <label htmlFor="coach-code" className="block font-mono text-[10px] uppercase tracking-[0.18em] text-[rgba(245,241,232,0.6)] mb-2">
          Code coach
        </label>
        <div className="relative">
          <Lock size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[rgba(245,241,232,0.45)]" />
          <input
            id="coach-code"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="w-full pl-10 pr-4 py-3 rounded-xl bg-[rgba(10,22,40,0.8)] border border-[rgba(0,191,255,0.25)] text-[#F5F1E8] text-lg tracking-widest focus:outline-none focus:border-[#00BFFF]"
          />
        </div>

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-400">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={!code.trim() || submitting}
          className="mt-5 w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-gradient-to-r from-[#00BFFF] to-[#0088cc] text-[#0A1628] font-extrabold disabled:opacity-50 active:scale-[0.98] transition-all"
        >
          {submitting && <Loader2 size={18} className="animate-spin" />}
          <span>Entrer</span>
        </button>
      </form>
    </div>
  );
}
