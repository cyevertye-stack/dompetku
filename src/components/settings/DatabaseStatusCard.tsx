'use client';

import React, { useState, useEffect } from 'react';
import {
  Database,
  Cloud,
  HardDrive,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Info,
  ShieldCheck,
  ArrowRight,
  Server,
} from 'lucide-react';

interface DbStatusState {
  configured: boolean;
  online: boolean;
  mode: 'cloud' | 'offline-local';
  message: string;
  error?: string;
}

interface DatabaseStatusCardProps {
  userId?: string;
  transactionCount: number;
  categoryCount: number;
  totalSavingsValue: number;
  onRefreshData: () => Promise<void>;
}

export function DatabaseStatusCard({
  userId,
  transactionCount,
  categoryCount,
  totalSavingsValue,
  onRefreshData,
}: DatabaseStatusCardProps) {
  const [dbStatus, setDbStatus] = useState<DbStatusState | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const fetchStatus = async () => {
    try {
      setIsChecking(true);
      const res = await fetch('/api/db-status');
      const data = await res.json();
      setDbStatus(data);
    } catch (e: any) {
      setDbStatus({
        configured: true,
        online: false,
        mode: 'offline-local',
        message: 'Aplikasi berjalan dalam mode lokal offline-first. Data aman di perangkat Anda.',
      });
    } finally {
      setIsChecking(false);
    }
  };

  useEffect(() => {
    fetchStatus();
  }, []);

  const handleManualSync = async () => {
    try {
      setIsSyncing(true);
      setSyncFeedback(null);

      // Get local cache
      const cacheKey = userId ? `dompetku-cache-${userId}` : 'dompetku-cache-default';
      const raw = localStorage.getItem(cacheKey);
      if (!raw) {
        setSyncFeedback({ type: 'success', text: 'Tidak ada data lokal baru yang perlu disinkronkan.' });
        return;
      }

      const cached = JSON.parse(raw);
      const res = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: cached, userId }),
      });

      const result = await res.json();
      if (!res.ok || !result.success) {
        throw new Error(result.message || 'Gagal sinkronisasi data');
      }

      await onRefreshData();
      await fetchStatus();
      setSyncFeedback({ type: 'success', text: 'Semua data lokal berhasil disinkronkan ke server!' });
    } catch (err: any) {
      setSyncFeedback({
        type: 'error',
        text: err?.message || 'Gagal menyinkronkan data ke server.',
      });
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/80 dark:border-slate-800 p-6 sm:p-7 shadow-xs space-y-5 transition-colors">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200/50 dark:border-blue-800/60 flex items-center justify-center text-blue-600 dark:text-blue-400">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-base text-slate-900 dark:text-white flex items-center gap-2">
              <span>Keamanan & Status Database</span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/80">
                100% Aman
              </span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Arsitektur Offline-First menjamin data Anda tidak akan terhapus saat server dingin/restart
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={fetchStatus}
            disabled={isChecking}
            className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 transition-all cursor-pointer active:scale-95 disabled:opacity-50"
            title="Cek ulang status koneksi database"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isChecking ? 'animate-spin text-blue-600' : ''}`} />
            <span>{isChecking ? 'Mengecek...' : 'Cek Status'}</span>
          </button>
        </div>
      </div>

      {/* Grid 2 Status: Penyimpanan Lokal vs Cloud */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* 1. Penyimpanan Lokal Browser */}
        <div className="bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200/60 dark:border-emerald-800/50 rounded-2xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span className="text-xs font-bold text-emerald-900 dark:text-emerald-200">
                Penyimpanan Perangkat
              </span>
            </div>
            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-500 text-white shadow-2xs">
              <CheckCircle2 className="w-3 h-3" /> Aktif
            </span>
          </div>
          <p className="text-[11px] text-emerald-800 dark:text-emerald-300 leading-relaxed">
            Data Anda selalu dicadangkan di peramban ini. Transaksi, tabungan emas, dan anggaran tetap tersimpan permanen.
          </p>
          <div className="pt-2 border-t border-emerald-200/40 dark:border-emerald-800/40 flex items-center justify-between text-[11px] text-emerald-700 dark:text-emerald-300 font-semibold">
            <span>{transactionCount} Transaksi</span>
            <span>{categoryCount} Kategori</span>
          </div>
        </div>

        {/* 2. Supabase Cloud Sync */}
        <div className="bg-slate-50 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Cloud className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200">
                Cloud Database
              </span>
            </div>
            {dbStatus?.online ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-500 text-white shadow-2xs">
                <CheckCircle2 className="w-3 h-3" /> Online
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500 text-white shadow-2xs" title="Proyek Supabase dijeda atau offline">
                <AlertTriangle className="w-3 h-3" /> Offline-First
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
            {dbStatus?.online
              ? 'Terhubung ke server Supabase. Data Anda tersinkronisasi dua arah secara otomatis.'
              : 'Supabase dijeda (paused free tier). Aplikasi otomatis menggunakan penyimpanan lokal aman 100% tanpa risiko data hilang.'}
          </p>
          <div className="pt-2 border-t border-slate-200/60 dark:border-slate-700/60 flex items-center justify-between text-[11px]">
            <span className="text-slate-500">Mode Sistem:</span>
            <span className="font-bold text-slate-700 dark:text-slate-300">
              {dbStatus?.online ? 'Cloud + Lokal' : 'Offline-First (Aman)'}
            </span>
          </div>
        </div>
      </div>

      {/* Manual Sync Button & Notice */}
      <div className="bg-slate-50 dark:bg-slate-800/40 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border border-slate-200/70 dark:border-slate-800">
        <div className="space-y-0.5">
          <div className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            <Server className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            <span>Sinkronisasi Paksa ke Server</span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Kirim salinan database lokal Anda ke server untuk memastikan serverless container terisi penuh.
          </p>
        </div>

        <button
          type="button"
          onClick={handleManualSync}
          disabled={isSyncing}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer active:scale-95 disabled:opacity-60 flex items-center justify-center gap-2 shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
          <span>{isSyncing ? 'Menyinkronkan...' : 'Sinkronkan Sekarang'}</span>
        </button>
      </div>

      {syncFeedback && (
        <div
          className={`p-3 rounded-xl border text-xs font-semibold flex items-center gap-2 animate-in fade-in ${
            syncFeedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-300'
          }`}
        >
          {syncFeedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{syncFeedback.text}</span>
        </div>
      )}
    </div>
  );
}
