import { NextResponse } from 'next/server';
import { hasSupabaseConfig, supabase } from '@/lib/supabase';
import { isSupabaseTemporarilyDisabled, markSupabaseError } from '@/lib/storage';

export async function GET() {
  if (!hasSupabaseConfig) {
    return NextResponse.json({
      configured: false,
      online: false,
      mode: 'offline-local',
      message: 'Mode Penyimpanan Lokal Aktif (Offline-First). Semua data tersimpan aman di browser Anda.',
    });
  }

  if (isSupabaseTemporarilyDisabled()) {
    return NextResponse.json({
      configured: true,
      online: false,
      mode: 'offline-local',
      message: 'Koneksi ke Supabase dijeda atau offline. Aplikasi tetap berjalan normal dengan penyimpanan lokal perangkat Anda.',
    });
  }

  try {
    // Fast ping with 2.5s timeout
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Connection timeout (2.5s)')), 2500)
    );

    const queryPromise = supabase.from('categories').select('id').limit(1);

    const { error } = (await Promise.race([queryPromise, timeoutPromise])) as any;

    if (error) {
      markSupabaseError(error);
      return NextResponse.json({
        configured: true,
        online: false,
        mode: 'offline-local',
        message:
          'Proyek Supabase dijeda (paused) atau tidak dapat dijangkau. Data transaksi & tabungan Anda tetap tersimpan aman di perangkat ini.',
        error: error.message,
      });
    }

    return NextResponse.json({
      configured: true,
      online: true,
      mode: 'cloud',
      message: 'Terhubung ke Database Cloud Supabase & Sinkronisasi Lokal Aktif.',
    });
  } catch (err: any) {
    markSupabaseError(err);
    return NextResponse.json({
      configured: true,
      online: false,
      mode: 'offline-local',
      message:
        'Proyek Supabase tidak merespon (DNS atau timeout). Data Anda 100% aman tersimpan di browser & memori lokal.',
      error: err?.message,
    });
  }
}
