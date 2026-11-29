import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Globe,
  KeyRound,
  Loader2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { YouTubeCookiesStatus } from '../types';

interface YouTubeCookiesModalProps {
  isOpen: boolean;
  status: YouTubeCookiesStatus | null;
  isSaving: boolean;
  isClearing: boolean;
  isSavingProxy: boolean;
  isClearingProxy: boolean;
  error: string | null;
  successMessage: string | null;
  onClose: () => void;
  onSave: (cookiesText: string) => Promise<boolean>;
  onClear: () => Promise<void>;
  onSaveProxy: (proxyUrl: string) => Promise<boolean>;
  onClearProxy: () => Promise<void>;
}

export function YouTubeCookiesModal({
  isOpen,
  status,
  isSaving,
  isClearing,
  isSavingProxy,
  isClearingProxy,
  error,
  successMessage,
  onClose,
  onSave,
  onClear,
  onSaveProxy,
  onClearProxy,
}: YouTubeCookiesModalProps) {
  const [cookiesText, setCookiesText] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [selectedFilename, setSelectedFilename] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isBusy = isSaving || isClearing || isSavingProxy || isClearingProxy;

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isBusy, onClose]);

  if (!isOpen) return null;

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    setLocalError(null);
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (file.size > 512 * 1024) {
      setLocalError('Selected file is larger than 512 KB. Export only YouTube cookies.');
      return;
    }

    try {
      const text = await file.text();
      setSelectedFilename(file.name);
      setCookiesText(text);
    } catch {
      setLocalError('Could not read the selected file. Try pasting its contents below.');
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalError(null);

    if (!cookiesText.trim()) {
      setLocalError('Upload a cookies.txt file or paste your YouTube Netscape cookies first.');
      return;
    }

    const ok = await onSave(cookiesText);
    if (ok) {
      setCookiesText('');
      setSelectedFilename(null);
    }
  };

  const handleSaveProxyClick = async () => {
    setLocalError(null);
    const trimmed = proxyUrl.trim();
    if (!trimmed) {
      setLocalError('Enter a residential proxy URL (for example http://user:pass@host:port).');
      return;
    }

    const ok = await onSaveProxy(trimmed);
    if (ok) {
      setProxyUrl('');
    }
  };

  const displayError = localError || error;

  const statusLabel = status?.configured
    ? status.source === 'uploaded'
      ? `Active (Uploaded · ${status.cookieCount} cookies)`
      : `Active (Server Env · ${status.cookieCount} cookies)`
    : 'Not configured';

  const proxyStatusLabel = status?.hasProxy
    ? status.proxySource === 'uploaded'
      ? 'Proxy active (Saved)'
      : 'Proxy active (Server Env)'
    : 'No proxy configured';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="youtube-cookies-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="relative max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-white/[0.12] bg-[#12121C] p-6 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-fuchsia-500/30 bg-fuchsia-500/10 text-fuchsia-300">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </span>
            <div>
              <h2 id="youtube-cookies-title" className="text-lg font-bold text-white">
                YouTube Cookies &amp; Proxy
              </h2>
              <p className="mt-1 text-sm text-zinc-400">
                Upload Netscape <code className="font-mono text-zinc-200">cookies.txt</code> and
                optionally a residential proxy so cloud hosts can download YouTube videos without
                HTTP 403 or bot blocks.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Close YouTube cookies dialog"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/[0.08] hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-400 disabled:opacity-50"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Current Server Status Summary (unboxed metadata) */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4 text-xs">
          <div className="flex flex-wrap items-center gap-2 text-zinc-300">
            <span className="text-zinc-500">Status:</span>
            <span
              className={`inline-flex items-center gap-1.5 font-semibold ${
                status?.configured ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              {status?.configured ? (
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{statusLabel}</span>
            </span>
            {status?.configured && (
              <>
                <span aria-hidden="true" className="text-zinc-600">
                  ·
                </span>
                <span className="text-zinc-400">
                  {status.hasAuthSession ? 'Signed-in session detected' : 'Guest cookies only'}
                </span>
              </>
            )}
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className={status?.hasProxy ? 'font-medium text-emerald-300' : 'text-zinc-400'}>
              {proxyStatusLabel}
            </span>
          </div>

          {status?.source === 'uploaded' && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onClear()}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-semibold text-rose-200 hover:bg-rose-500/20 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:opacity-50"
            >
              {isClearing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>Removing...</span>
                </>
              ) : (
                <>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Remove Uploaded Cookies</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Feedback alerts */}
        {displayError && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3.5 text-sm text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
            <span>{displayError}</span>
          </div>
        )}

        {successMessage && !displayError && (
          <div
            role="status"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-sm text-emerald-200"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
            <span>{successMessage}</span>
          </div>
        )}

        {/* Upload / Paste Form */}
        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label htmlFor="youtube-cookies-textarea" className="text-sm font-medium text-zinc-200">
              Upload <code className="font-mono text-zinc-100">cookies.txt</code> or paste below
            </label>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,text/plain"
                onChange={handleFileChange}
                className="sr-only"
                aria-label="Choose cookies.txt file"
              />
              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.05] px-3.5 text-xs font-semibold text-zinc-100 hover:bg-white/[0.1] transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-400 disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5 text-fuchsia-300" aria-hidden="true" />
                <span>Choose cookies.txt File</span>
              </button>
            </div>
          </div>

          {selectedFilename && (
            <div className="flex items-center gap-2 text-xs text-zinc-300">
              <FileText className="h-3.5 w-3.5 text-fuchsia-300" aria-hidden="true" />
              <span className="truncate">Loaded file: {selectedFilename}</span>
            </div>
          )}

          <textarea
            id="youtube-cookies-textarea"
            value={cookiesText}
            disabled={isBusy}
            onChange={(e) => {
              setCookiesText(e.target.value);
              if (localError) setLocalError(null);
            }}
            rows={6}
            spellCheck={false}
            placeholder={
              '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1799999999\tSAPISID\t...\n\n(Supports raw Netscape cookies.txt or base64-encoded cookies.txt)'
            }
            className="w-full rounded-xl border border-white/[0.12] bg-[#0A0A12] p-3.5 font-mono text-xs leading-relaxed text-zinc-200 placeholder:text-zinc-600 focus:border-fuchsia-400/70 focus:outline-none focus:ring-2 focus:ring-fuchsia-500/25 disabled:opacity-60"
          />

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            <button
              type="submit"
              disabled={isBusy || !cookiesText.trim()}
              className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-purple-600 via-fuchsia-600 to-pink-600 px-5 text-sm font-semibold text-white hover:brightness-110 transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-300 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSaving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Saving Cookies...</span>
                </>
              ) : (
                <>
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                  <span>Save YouTube Cookies</span>
                </>
              )}
            </button>
          </div>
        </form>

        {/* Residential Proxy Section */}
        <div className="mt-5 space-y-3 border-t border-white/[0.08] pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <label
                htmlFor="youtube-proxy-input"
                className="flex items-center gap-2 text-sm font-medium text-zinc-200"
              >
                <Globe className="h-4 w-4 text-fuchsia-300" aria-hidden="true" />
                <span>Residential Proxy (recommended on Render / cloud hosts)</span>
              </label>
              <p className="mt-1 text-xs text-zinc-400">
                If YouTube still returns HTTP 403 on this server IP even with cookies, route
                YouTube requests through a residential HTTP or SOCKS5 proxy. Stored in server memory
                only and never sent back to the browser.
              </p>
            </div>
            {status?.proxySource === 'uploaded' && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onClearProxy()}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-semibold text-rose-200 hover:bg-rose-500/20 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:opacity-50"
              >
                {isClearingProxy ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Removing...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Remove Proxy</span>
                  </>
                )}
              </button>
            )}
          </div>

          <div className="flex flex-col gap-2.5 sm:flex-row">
            <input
              id="youtube-proxy-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              disabled={isBusy}
              value={proxyUrl}
              onChange={(e) => {
                setProxyUrl(e.target.value);
                if (localError) setLocalError(null);
              }}
              placeholder="http://user:pass@residential-proxy.example.com:8080 or socks5://..."
              className="flex-1 rounded-xl border border-white/[0.12] bg-[#0A0A12] px-3.5 py-2.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-fuchsia-400/70 focus:outline-none focus:ring-2 focus:ring-fuchsia-500/25 disabled:opacity-60"
            />
            <button
              type="button"
              disabled={isBusy || !proxyUrl.trim()}
              onClick={() => void handleSaveProxyClick()}
              className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-xl border border-fuchsia-400/40 bg-fuchsia-500/15 px-4 text-xs font-semibold text-fuchsia-100 hover:bg-fuchsia-500/25 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-400 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSavingProxy ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>Saving...</span>
                </>
              ) : (
                <span>Save Proxy</span>
              )}
            </button>
          </div>
        </div>

        {/* Instructions & Footer */}
        <div className="mt-5 space-y-1.5 border-t border-white/[0.07] pt-4 text-xs leading-relaxed text-zinc-400">
          <p className="font-semibold text-zinc-200">How to export YouTube cookies safely:</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>
              Open an Incognito browser window and sign in to a dedicated YouTube account at{' '}
              <code className="font-mono text-zinc-300">youtube.com</code>.
            </li>
            <li>
              Use the <strong className="text-zinc-200">Get cookies.txt LOCALLY</strong> Chrome
              extension to export <code className="font-mono text-zinc-300">cookies.txt</code> in
              Netscape format, then close the Incognito window.
            </li>
            <li>
              Upload that file above. Only <code className="font-mono text-zinc-300">youtube.com</code>{' '}
              and <code className="font-mono text-zinc-300">google.com</code> rows are kept in
              server memory—other sites are stripped and raw cookies or proxy credentials are never
              sent back to the browser.
            </li>
          </ol>
        </div>

        <div className="mt-4 flex items-center justify-end">
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-white/15 bg-white/[0.04] px-4 text-sm font-semibold text-zinc-200 hover:bg-white/[0.09] transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-400 disabled:opacity-50"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
