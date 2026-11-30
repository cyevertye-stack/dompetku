import { NextRequest, NextResponse } from 'next/server';
import { restoreAppState } from '@/lib/storage';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || !body.state) {
      return NextResponse.json(
        { success: false, message: 'Data sinkronisasi tidak valid' },
        { status: 400 }
      );
    }

    await restoreAppState(body.state);
    return NextResponse.json({
      success: true,
      message: 'Server storage berhasil disinkronkan dengan data lokal',
    });
  } catch (error: any) {
    console.error('Error syncing state to server:', error);
    return NextResponse.json(
      { success: false, message: error?.message || 'Gagal sinkronisasi data' },
      { status: 500 }
    );
  }
}
