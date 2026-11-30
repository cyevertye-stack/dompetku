import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  AppState,
  Category,
  GoldSavings,
  GoldTransaction,
  MonthlyBudget,
  SavingsGoal,
  SavingsTransaction,
  Transaction,
  TransactionFilter,
} from './types';
import { DEFAULT_CATEGORIES, generateSampleTransactions } from './sample-data';
import { getCurrentMonthString } from './formatters';
import { hasSupabaseConfig, supabase } from './supabase';

let lastSupabaseErrorTime = 0;
const SUPABASE_BACKOFF_MS = 60000;

export function isSupabaseTemporarilyDisabled(): boolean {
  return Date.now() - lastSupabaseErrorTime < SUPABASE_BACKOFF_MS;
}

export function markSupabaseError(error?: any): void {
  lastSupabaseErrorTime = Date.now();
  if (process.env.NODE_ENV !== 'production') {
    console.warn('Supabase offline or unreachable, switching to local offline storage:', error?.message || error);
  }
}

// In-memory state cache to prevent data loss within a running node process
let inMemoryState: AppState | null = null;

function getDataFilePath(): string {
  try {
    const defaultDir = path.join(process.cwd(), 'data');
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    const testFile = path.join(defaultDir, '.write-test');
    fs.writeFileSync(testFile, 'ok');
    fs.unlinkSync(testFile);
    return path.join(defaultDir, 'dompetku.json');
  } catch (e) {
    // Read-only filesystem (e.g. Vercel Lambda /var/task) -> use os.tmpdir()
    const tmpDir = path.join(os.tmpdir(), 'dompetku-data');
    if (!fs.existsSync(tmpDir)) {
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
      } catch (err) {}
    }
    return path.join(tmpDir, 'dompetku.json');
  }
}

const DATA_FILE = getDataFilePath();
const DATA_DIR = path.dirname(DATA_FILE);

function getDefaultState(): AppState {
  return {
    categories: [...DEFAULT_CATEGORIES],
    transactions: [],
    monthlyBudgets: {},
    savingsGoals: [],
    savingsTransactions: [],
    goldSavings: [],
    goldTransactions: [],
  };
}

function ensureDataFile(): AppState {
  if (inMemoryState) {
    return inMemoryState;
  }

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    if (!fs.existsSync(DATA_FILE)) {
      const defaultState = getDefaultState();
      try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(defaultState, null, 2), 'utf-8');
      } catch (e) {}
      inMemoryState = defaultState;
      return defaultState;
    }

    const content = fs.readFileSync(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(content) as AppState;

    if (!parsed.categories || parsed.categories.length === 0) parsed.categories = [...DEFAULT_CATEGORIES];
    if (!parsed.transactions) parsed.transactions = [];
    if (!parsed.monthlyBudgets) parsed.monthlyBudgets = {};
    if (!parsed.savingsGoals) parsed.savingsGoals = [];
    if (!parsed.savingsTransactions) parsed.savingsTransactions = [];
    if (!parsed.goldSavings) parsed.goldSavings = [];
    if (!parsed.goldTransactions) parsed.goldTransactions = [];

    inMemoryState = parsed;
    return parsed;
  } catch (error) {
    const fallback = getDefaultState();
    inMemoryState = fallback;
    return fallback;
  }
}

function saveData(state: AppState): void {
  inMemoryState = state;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (error) {
    // If primary write failed, try /tmp fallback
    try {
      const tmpPath = path.join(os.tmpdir(), 'dompetku.json');
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
    } catch (e) {
      // In-memory state remains intact
    }
  }
}

// TRANSACTIONS
interface TxMeta {
  type?: 'expense' | 'income';
  userId?: string;
}

function encodeTxNotes(notes: string | undefined | null, meta: TxMeta): string {
  const clean = (notes || '').trim();
  return `[META:${JSON.stringify(meta)}]${clean}`;
}

function decodeTxNotes(rawNotes: string | undefined | null, row?: any): {
  notes: string;
  type: 'expense' | 'income';
  userId?: string;
} {
  let type: 'expense' | 'income' = (row?.type as any) || 'expense';
  let userId: string | undefined = row?.user_id || undefined;
  let notes = (rawNotes || '').trim();

  if (notes.startsWith('[META:') && notes.includes(']')) {
    const closingIdx = notes.indexOf(']');
    const metaStr = notes.substring(6, closingIdx);
    try {
      const parsed = JSON.parse(metaStr);
      if (!row?.type && parsed.type) type = parsed.type;
      if (!row?.user_id && parsed.userId) userId = parsed.userId;
      notes = notes.substring(closingIdx + 1).trim();
    } catch (e) {}
  }

  return { notes, type, userId };
}

async function ensureCategoryExistsInSupabase(categoryId: string, userId?: string) {
  if (!hasSupabaseConfig || isSupabaseTemporarilyDisabled() || !categoryId) return;
  try {
    const { data, error } = await supabase.from('categories').select('id').eq('id', categoryId).maybeSingle();
    if (error) {
      markSupabaseError(error);
      return;
    }
    if (!data) {
      // Auto-create category in Supabase to satisfy foreign key constraint!
      const catName = categoryId
        .replace('cat-exp-', '')
        .replace('cat-income-', '')
        .replace(/-/g, ' ');

      const formattedName = catName.charAt(0).toUpperCase() + catName.slice(1);

      await supabase.from('categories').insert({
        id: categoryId,
        name: formattedName || 'Kategori',
        icon: 'Tag',
        color: '#3B82F6',
        budget_limit: 0,
        is_default: true,
      });
    }
  } catch (e) {
    markSupabaseError(e);
  }
}

export async function getTransactions(filter?: TransactionFilter): Promise<Transaction[]> {
  // 1. Try Supabase
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      let query = supabase
        .from('transactions')
        .select('*')
        .order('date', { ascending: false });

      const { data, error } = await query;

      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        let list: Transaction[] = data.map((row) => {
          const decoded = decodeTxNotes(row.notes, row);
          return {
            id: row.id,
            userId: decoded.userId,
            title: row.title,
            amount: Number(row.amount),
            type: decoded.type,
            categoryId: row.category_id,
            date: typeof row.date === 'string' ? row.date.split('T')[0] : row.date,
            paymentMethod: row.payment_method,
            notes: decoded.notes,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        });

        // Filter by user ID
        if (filter?.userId) {
          list = list.filter((t) => !t.userId || t.userId === filter.userId);
        }

        if (filter) {
          if (filter.type && filter.type !== 'all') {
            list = list.filter((t) => (t.type || 'expense') === filter.type);
          }
          if (filter.search && filter.search.trim() !== '') {
            const q = filter.search.toLowerCase().trim();
            list = list.filter(
              (t) =>
                t.title.toLowerCase().includes(q) ||
                (t.notes && t.notes.toLowerCase().includes(q))
            );
          }
          if (filter.categoryId && filter.categoryId !== 'all') {
            list = list.filter((t) => t.categoryId === filter.categoryId);
          }
          if (filter.paymentMethod && filter.paymentMethod !== 'all') {
            list = list.filter((t) => t.paymentMethod === filter.paymentMethod);
          }
          if (filter.month && filter.month !== 'all') {
            if (filter.month.startsWith('-')) {
              const m = filter.month.substring(1);
              list = list.filter((t) => t.date.split('-')[1] === m);
            } else if (filter.month.length === 4) {
              list = list.filter((t) => t.date.startsWith(`${filter.month}-`));
            } else {
              list = list.filter((t) => t.date.startsWith(filter.month!));
            }
          }
          if (filter.startDate) {
            list = list.filter((t) => t.date >= filter.startDate!);
          }
          if (filter.endDate) {
            list = list.filter((t) => t.date <= filter.endDate!);
          }
          if (filter.sortBy === 'date-asc') {
            list.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
          } else if (filter.sortBy === 'amount-desc') {
            list.sort((a, b) => b.amount - a.amount);
          } else if (filter.sortBy === 'amount-asc') {
            list.sort((a, b) => a.amount - b.amount);
          } else {
            list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
          }
        }

        return list;
      }
    } catch (err) {
      markSupabaseError(err);
    }
  }

  // 2. Fallback to Local Storage
  const state = ensureDataFile();
  let list = [...(state.transactions || [])];

  if (filter?.userId) {
    list = list.filter((t) => !t.userId || t.userId === filter.userId);
  }

  if (!filter) {
    return list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  if (filter.type && filter.type !== 'all') {
    list = list.filter((t) => (t.type || 'expense') === filter.type);
  }
  if (filter.search && filter.search.trim() !== '') {
    const q = filter.search.toLowerCase().trim();
    list = list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.notes && t.notes.toLowerCase().includes(q))
    );
  }
  if (filter.categoryId && filter.categoryId !== 'all') {
    list = list.filter((t) => t.categoryId === filter.categoryId);
  }
  if (filter.paymentMethod && filter.paymentMethod !== 'all') {
    list = list.filter((t) => t.paymentMethod === filter.paymentMethod);
  }
  if (filter.month && filter.month !== 'all') {
    if (filter.month.startsWith('-')) {
      const m = filter.month.substring(1);
      list = list.filter((t) => t.date.split('-')[1] === m);
    } else if (filter.month.length === 4) {
      list = list.filter((t) => t.date.startsWith(`${filter.month}-`));
    } else {
      list = list.filter((t) => t.date.startsWith(filter.month!));
    }
  }
  if (filter.startDate) {
    list = list.filter((t) => t.date >= filter.startDate!);
  }
  if (filter.endDate) {
    list = list.filter((t) => t.date <= filter.endDate!);
  }
  if (filter.sortBy === 'date-asc') {
    list.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  } else if (filter.sortBy === 'amount-desc') {
    list.sort((a, b) => b.amount - a.amount);
  } else if (filter.sortBy === 'amount-asc') {
    list.sort((a, b) => a.amount - b.amount);
  } else {
    list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  return list;
}

export async function getTransaction(id: string): Promise<Transaction | null> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .eq('id', id)
        .single();

      if (error) {
        markSupabaseError(error);
      } else if (data) {
        const decoded = decodeTxNotes(data.notes, data);
        return {
          id: data.id,
          userId: decoded.userId,
          title: data.title,
          amount: Number(data.amount),
          type: decoded.type,
          categoryId: data.category_id,
          date: typeof data.date === 'string' ? data.date.split('T')[0] : data.date,
          paymentMethod: data.payment_method,
          notes: decoded.notes,
          createdAt: data.created_at,
          updatedAt: data.updated_at,
        };
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  return state.transactions.find((t) => t.id === id) || null;
}

export async function createTransaction(
  payload: Omit<Transaction, 'id' | 'createdAt' | 'updatedAt'>
): Promise<Transaction> {
  const now = new Date().toISOString();
  const newTx: Transaction = {
    ...payload,
    type: payload.type || 'expense',
    id: `tx-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    createdAt: now,
    updatedAt: now,
  };

  // 1. Ensure category exists in Supabase so foreign key constraint NEVER fails
  await ensureCategoryExistsInSupabase(newTx.categoryId, newTx.userId);

  // 2. Encode type and userId into notes
  const metaNotes = encodeTxNotes(newTx.notes, { type: newTx.type, userId: newTx.userId });

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      // Attempt 1: Full payload with type and user_id
      const { error } = await supabase.from('transactions').insert({
        id: newTx.id,
        user_id: newTx.userId || null,
        title: newTx.title,
        amount: newTx.amount,
        type: newTx.type || 'expense',
        category_id: newTx.categoryId,
        date: newTx.date,
        payment_method: newTx.paymentMethod,
        notes: metaNotes,
        created_at: newTx.createdAt,
        updated_at: newTx.updatedAt,
      });

      // Attempt 2: If type or user_id column doesn't exist in Supabase schema cache
      if (error) {
        const { error: retryError } = await supabase.from('transactions').insert({
          id: newTx.id,
          title: newTx.title,
          amount: newTx.amount,
          category_id: newTx.categoryId,
          date: newTx.date,
          payment_method: newTx.paymentMethod,
          notes: metaNotes,
          created_at: newTx.createdAt,
          updated_at: newTx.updatedAt,
        });

        if (retryError) {
          markSupabaseError(retryError);
        }
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  state.transactions.unshift(newTx);
  saveData(state);

  return newTx;
}

export async function updateTransaction(
  id: string,
  payload: Partial<Omit<Transaction, 'id' | 'createdAt' | 'updatedAt'>>
): Promise<Transaction | null> {
  const now = new Date().toISOString();

  if (payload.categoryId) {
    await ensureCategoryExistsInSupabase(payload.categoryId, payload.userId);
  }

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { data: existing } = await supabase
        .from('transactions')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      const existingDecoded = existing ? decodeTxNotes(existing.notes, existing) : { notes: '', type: 'expense' as const, userId: undefined };

      const finalType = payload.type !== undefined ? payload.type : existingDecoded.type;
      const finalUserId = payload.userId !== undefined ? payload.userId : existingDecoded.userId;
      const finalNotes = payload.notes !== undefined ? payload.notes : existingDecoded.notes;

      const metaNotes = encodeTxNotes(finalNotes, { type: finalType, userId: finalUserId });

      const fullUpdate: Record<string, any> = {
        updated_at: now,
        notes: metaNotes,
      };
      if (payload.title !== undefined) fullUpdate.title = payload.title;
      if (payload.amount !== undefined) fullUpdate.amount = payload.amount;
      if (payload.type !== undefined) fullUpdate.type = payload.type;
      if (payload.userId !== undefined) fullUpdate.user_id = payload.userId;
      if (payload.categoryId !== undefined) fullUpdate.category_id = payload.categoryId;
      if (payload.date !== undefined) fullUpdate.date = payload.date;
      if (payload.paymentMethod !== undefined) fullUpdate.payment_method = payload.paymentMethod;

      const { error } = await supabase.from('transactions').update(fullUpdate).eq('id', id);
      if (error) {
        delete fullUpdate.type;
        delete fullUpdate.user_id;
        const { error: retryError } = await supabase.from('transactions').update(fullUpdate).eq('id', id);
        if (retryError) markSupabaseError(retryError);
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const index = state.transactions.findIndex((t) => t.id === id);
  if (index === -1) {
    const updatedTx: Transaction = {
      id,
      title: payload.title || 'Transaksi',
      amount: payload.amount || 0,
      type: payload.type || 'expense',
      categoryId: payload.categoryId || 'cat-exp-lainnya',
      date: payload.date || new Date().toISOString().split('T')[0],
      paymentMethod: payload.paymentMethod || 'Tunai',
      notes: payload.notes || '',
      userId: payload.userId,
      createdAt: now,
      updatedAt: now,
    };
    state.transactions.unshift(updatedTx);
    saveData(state);
    return updatedTx;
  }

  const updated: Transaction = {
    ...state.transactions[index],
    ...payload,
    updatedAt: now,
  };

  state.transactions[index] = updated;
  saveData(state);
  return updated;
}

export async function deleteTransaction(id: string): Promise<boolean> {
  let supabaseDeleted = false;
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('transactions').delete().eq('id', id);
      if (!error) {
        supabaseDeleted = true;
      } else {
        markSupabaseError(error);
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const initialLength = state.transactions.length;
  state.transactions = state.transactions.filter((t) => t.id !== id);
  const localDeleted = state.transactions.length !== initialLength;

  if (localDeleted) {
    saveData(state);
  }

  // Always return true if it was removed or idempotent
  return true;
}

// CATEGORIES
export async function getCategories(userId?: string): Promise<Category[]> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { data, error } = await supabase
        .from('categories')
        .select('*');

      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        return data.map((row) => ({
          id: row.id,
          userId: row.user_id || undefined,
          name: row.name,
          icon: row.icon || 'Tag',
          color: row.color || '#3B82F6',
          budgetLimit: Number(row.budget_limit) || 0,
          isDefault: Boolean(row.is_default),
        }));
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  return (state.categories || []).filter((c) => !userId || c.userId === userId || c.isDefault);
}

export async function createCategory(payload: Omit<Category, 'id'>): Promise<Category> {
  const newCat: Category = {
    ...payload,
    id: `cat-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
  };

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const catData: Record<string, any> = {
        id: newCat.id,
        name: newCat.name,
        icon: newCat.icon,
        color: newCat.color,
        budget_limit: newCat.budgetLimit,
        is_default: Boolean(newCat.isDefault),
      };
      if (newCat.userId) {
        catData.user_id = newCat.userId;
      }

      const { error } = await supabase.from('categories').insert(catData);
      if (error) {
        delete catData.user_id;
        const { error: retryError } = await supabase.from('categories').insert(catData);
        if (retryError) markSupabaseError(retryError);
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  state.categories.push(newCat);
  saveData(state);
  return newCat;
}

export async function updateCategory(
  id: string,
  payload: Partial<Omit<Category, 'id'>>
): Promise<Category | null> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const updateData: Record<string, any> = {};
      if (payload.name !== undefined) updateData.name = payload.name;
      if (payload.icon !== undefined) updateData.icon = payload.icon;
      if (payload.color !== undefined) updateData.color = payload.color;
      if (payload.budgetLimit !== undefined) updateData.budget_limit = payload.budgetLimit;

      const { error } = await supabase.from('categories').update(updateData).eq('id', id);
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const index = state.categories.findIndex((c) => c.id === id);
  if (index === -1) return null;

  const updated: Category = {
    ...state.categories[index],
    ...payload,
  };

  state.categories[index] = updated;
  saveData(state);
  return updated;
}

export async function deleteCategory(id: string): Promise<{ success: boolean; message?: string }> {
  const state = ensureDataFile();
  const usedInLocal = state.transactions.some((t) => t.categoryId === id);
  if (usedInLocal) {
    return {
      success: false,
      message: 'Kategori ini tidak dapat dihapus karena masih digunakan dalam transaksi!',
    };
  }

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      // Check if any transaction in Supabase uses this category
      const { data: usedTxs, error } = await supabase
        .from('transactions')
        .select('id')
        .eq('category_id', id)
        .limit(1);

      if (error) {
        markSupabaseError(error);
      } else if (usedTxs && usedTxs.length > 0) {
        return {
          success: false,
          message: 'Kategori ini tidak dapat dihapus karena masih digunakan dalam riwayat transaksi!',
        };
      } else {
        await supabase.from('categories').delete().eq('id', id);
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  state.categories = state.categories.filter((c) => c.id !== id);
  saveData(state);
  return { success: true };
}

// BUDGETS
export async function getMonthlyBudgets(userId?: string): Promise<Record<string, number>> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { data, error } = await supabase
        .from('monthly_budgets')
        .select('*');

      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        const budgetsMap: Record<string, number> = {};
        data.forEach((row) => {
          const my = row.month_year;
          if (row.user_id) {
            if (!userId || row.user_id === userId) {
              budgetsMap[my] = Number(row.amount);
            }
          } else if (userId && my.startsWith(`${userId}:`)) {
            budgetsMap[my.replace(`${userId}:`, '')] = Number(row.amount);
          } else {
            budgetsMap[my] = Number(row.amount);
          }
        });
        return budgetsMap;
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const budgetsMap: Record<string, number> = {};
  Object.entries(state.monthlyBudgets || {}).forEach(([k, v]) => {
    if (userId && k.startsWith(`${userId}:`)) {
      budgetsMap[k.replace(`${userId}:`, '')] = v;
    } else if (!userId) {
      budgetsMap[k] = v;
    }
  });

  return budgetsMap;
}

export async function setMonthlyBudget(
  monthYear: string,
  amount: number,
  userId?: string
): Promise<number> {
  const safeAmount = Math.max(0, amount);
  const now = new Date().toISOString();

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      // Try with user_id first
      const { error } = await supabase.from('monthly_budgets').upsert(
        {
          month_year: monthYear,
          user_id: userId || null,
          amount: safeAmount,
          updated_at: now,
        },
        { onConflict: 'month_year' }
      );

      // Fallback if user_id column doesn't exist
      if (error) {
        const { error: retryError } = await supabase.from('monthly_budgets').upsert(
          {
            month_year: monthYear,
            amount: safeAmount,
            updated_at: now,
          },
          { onConflict: 'month_year' }
        );
        if (retryError) markSupabaseError(retryError);
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (!state.monthlyBudgets) {
    state.monthlyBudgets = {};
  }
  const key = userId ? `${userId}:${monthYear}` : monthYear;
  state.monthlyBudgets[key] = safeAmount;
  saveData(state);
  return safeAmount;
}

// BACKUP & RESTORE
export async function getAppState(userId?: string): Promise<AppState> {
  const [
    categories,
    transactions,
    monthlyBudgets,
    savingsGoals,
    savingsTransactions,
    goldSavings,
    goldTransactions,
  ] = await Promise.all([
    getCategories(userId),
    getTransactions(userId ? { userId } : undefined),
    getMonthlyBudgets(userId),
    getSavingsGoals(userId),
    getSavingsTransactions(userId),
    getGoldSavings(userId),
    getGoldTransactions(userId),
  ]);

  return {
    categories,
    transactions,
    monthlyBudgets,
    savingsGoals,
    savingsTransactions,
    goldSavings,
    goldTransactions,
  };
}

export async function restoreAppState(newState: AppState): Promise<boolean> {
  if (!newState) {
    throw new Error('Format data backup tidak valid!');
  }
  const state = ensureDataFile();
  if (Array.isArray(newState.categories) && newState.categories.length > 0) {
    state.categories = newState.categories;
  }
  if (Array.isArray(newState.transactions)) {
    state.transactions = newState.transactions;
  }
  if (newState.monthlyBudgets && typeof newState.monthlyBudgets === 'object') {
    state.monthlyBudgets = { ...state.monthlyBudgets, ...newState.monthlyBudgets };
  }
  if (Array.isArray(newState.savingsGoals)) {
    state.savingsGoals = newState.savingsGoals;
  }
  if (Array.isArray(newState.savingsTransactions)) {
    state.savingsTransactions = newState.savingsTransactions;
  }
  if (Array.isArray(newState.goldSavings)) {
    state.goldSavings = newState.goldSavings;
  }
  if (Array.isArray(newState.goldTransactions)) {
    state.goldTransactions = newState.goldTransactions;
  }
  saveData(state);
  return true;
}

export async function seedDemoData(userId?: string): Promise<AppState> {
  const sample = generateSampleTransactions();
  const currentMonth = getCurrentMonthString();
  const state = ensureDataFile();

  const newCategories: Category[] = [
    {
      id: `cat-makanan-${Date.now()}`,
      userId,
      name: 'Makanan & Minuman',
      icon: 'Utensils',
      color: '#F97316',
      budgetLimit: 1500000,
    },
    {
      id: `cat-transportasi-${Date.now()}`,
      userId,
      name: 'Transportasi',
      icon: 'Car',
      color: '#3B82F6',
      budgetLimit: 600000,
    },
    {
      id: `cat-belanja-${Date.now()}`,
      userId,
      name: 'Belanja',
      icon: 'ShoppingBag',
      color: '#EC4899',
      budgetLimit: 500000,
    },
  ];

  state.categories = [...state.categories, ...newCategories];
  saveData(state);
  return state;
}

export async function resetAllData(userId?: string): Promise<AppState> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      if (userId) {
        await supabase.from('transactions').delete().eq('user_id', userId);
      } else {
        await supabase.from('transactions').delete().neq('id', '');
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (userId) {
    state.transactions = state.transactions.filter((t) => t.userId !== userId);
    state.categories = state.categories.filter((c) => c.userId !== userId);
    if (state.savingsGoals) state.savingsGoals = state.savingsGoals.filter((g) => g.userId !== userId);
    if (state.savingsTransactions) state.savingsTransactions = state.savingsTransactions.filter((s) => s.userId !== userId);
  } else {
    state.transactions = [];
    state.categories = [];
    state.monthlyBudgets = {};
    state.savingsGoals = [];
    state.savingsTransactions = [];
  }
  saveData(state);
  return state;
}

// -------------------------------------------------------------
// SAVINGS & GOALS (TABUNGAN & IMPIAN)
// -------------------------------------------------------------

export async function getSavingsGoals(userId?: string): Promise<SavingsGoal[]> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      let query = supabase.from('savings_goals').select('*').order('created_at', { ascending: false });
      if (userId) query = query.eq('user_id', userId);
      const { data, error } = await query;
      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        return data.map((row) => ({
          id: row.id,
          userId: row.user_id,
          title: row.title,
          targetAmount: Number(row.target_amount) || 0,
          currentAmount: Number(row.current_amount) || 0,
          targetDate: row.target_date || undefined,
          color: row.color || '#10B981',
          icon: row.icon || 'PiggyBank',
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const list = state.savingsGoals || [];
  if (userId) {
    return list.filter((g) => g.userId === userId || !g.userId);
  }
  return list;
}

export async function saveSavingsGoal(goal: SavingsGoal): Promise<SavingsGoal> {
  const now = new Date().toISOString();
  const toSave: SavingsGoal = {
    ...goal,
    id: goal.id || `goal-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    createdAt: goal.createdAt || now,
    updatedAt: now,
  };

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('savings_goals').upsert({
        id: toSave.id,
        user_id: toSave.userId || null,
        title: toSave.title,
        target_amount: toSave.targetAmount,
        current_amount: toSave.currentAmount,
        target_date: toSave.targetDate || null,
        color: toSave.color,
        icon: toSave.icon,
        updated_at: toSave.updatedAt,
      });
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (!state.savingsGoals) state.savingsGoals = [];
  const idx = state.savingsGoals.findIndex((g) => g.id === toSave.id);
  if (idx >= 0) {
    state.savingsGoals[idx] = toSave;
  } else {
    state.savingsGoals.unshift(toSave);
  }
  saveData(state);
  return toSave;
}

export async function deleteSavingsGoal(id: string, userId?: string): Promise<boolean> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('savings_goals').delete().eq('id', id);
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (state.savingsGoals) {
    state.savingsGoals = state.savingsGoals.filter((g) => g.id !== id);
  }
  if (state.savingsTransactions) {
    state.savingsTransactions = state.savingsTransactions.map((tx) =>
      tx.goalId === id ? { ...tx, goalId: undefined } : tx
    );
  }
  saveData(state);
  return true;
}

export async function getSavingsTransactions(userId?: string): Promise<SavingsTransaction[]> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      let query = supabase.from('savings_transactions').select('*').order('date', { ascending: false });
      if (userId) query = query.eq('user_id', userId);
      const { data, error } = await query;
      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        return data.map((row) => ({
          id: row.id,
          userId: row.user_id,
          goalId: row.goal_id || undefined,
          goalTitle: row.goal_title || undefined,
          type: row.type as 'deposit' | 'withdraw',
          amount: Number(row.amount) || 0,
          date: typeof row.date === 'string' ? row.date.split('T')[0] : row.date,
          notes: row.notes || '',
          createdAt: row.created_at,
        }));
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const list = state.savingsTransactions || [];
  if (userId) {
    return list.filter((s) => s.userId === userId || !s.userId);
  }
  return list;
}

export async function saveSavingsTransaction(tx: SavingsTransaction): Promise<SavingsTransaction> {
  const now = new Date().toISOString();
  const toSave: SavingsTransaction = {
    ...tx,
    id: tx.id || `sav-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    createdAt: tx.createdAt || now,
  };

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('savings_transactions').upsert({
        id: toSave.id,
        user_id: toSave.userId || null,
        goal_id: toSave.goalId || null,
        goal_title: toSave.goalTitle || null,
        type: toSave.type,
        amount: toSave.amount,
        date: toSave.date,
        notes: toSave.notes || null,
        created_at: toSave.createdAt,
      });
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (!state.savingsTransactions) state.savingsTransactions = [];
  const idx = state.savingsTransactions.findIndex((s) => s.id === toSave.id);
  if (idx >= 0) {
    state.savingsTransactions[idx] = toSave;
  } else {
    state.savingsTransactions.unshift(toSave);
  }

  // Update target goal currentAmount if linked
  if (toSave.goalId && state.savingsGoals) {
    const goal = state.savingsGoals.find((g) => g.id === toSave.goalId);
    if (goal) {
      const delta = toSave.type === 'deposit' ? toSave.amount : -toSave.amount;
      goal.currentAmount = Math.max(0, (goal.currentAmount || 0) + delta);
      goal.updatedAt = now;
      if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
        try {
          await supabase.from('savings_goals').update({ current_amount: goal.currentAmount }).eq('id', goal.id);
        } catch (e) {
          markSupabaseError(e);
        }
      }
    }
  }

  saveData(state);
  return toSave;
}

export async function deleteSavingsTransaction(id: string, userId?: string): Promise<boolean> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      // Revert goal amount in Supabase if linked to a goal
      const { data: txRow } = await supabase
        .from('savings_transactions')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (txRow && txRow.goal_id) {
        const { data: goalRow } = await supabase
          .from('savings_goals')
          .select('*')
          .eq('id', txRow.goal_id)
          .maybeSingle();

        if (goalRow) {
          const rev = txRow.type === 'deposit' ? -Number(txRow.amount) : Number(txRow.amount);
          const newAmount = Math.max(0, Number(goalRow.current_amount || 0) + rev);
          await supabase
            .from('savings_goals')
            .update({ current_amount: newAmount })
            .eq('id', txRow.goal_id);
        }
      }

      const { error } = await supabase.from('savings_transactions').delete().eq('id', id);
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (state.savingsTransactions) {
    const found = state.savingsTransactions.find((s) => s.id === id);
    if (found && found.goalId && state.savingsGoals) {
      const goal = state.savingsGoals.find((g) => g.id === found.goalId);
      if (goal) {
        // Reverse the effect
        const rev = found.type === 'deposit' ? -found.amount : found.amount;
        goal.currentAmount = Math.max(0, (goal.currentAmount || 0) + rev);
      }
    }
    state.savingsTransactions = state.savingsTransactions.filter((s) => s.id !== id);
    saveData(state);
  }
  return true;
}

// -------------------------------------------------------------
// TABUNGAN EMAS (GOLD SAVINGS & LOGAM MULIA)
// -------------------------------------------------------------

export async function getGoldSavings(userId?: string): Promise<GoldSavings[]> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      let query = supabase.from('gold_savings').select('*').order('purchase_date', { ascending: false });
      if (userId) query = query.eq('user_id', userId);
      const { data, error } = await query;
      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        return data.map((row) => ({
          id: row.id,
          userId: row.user_id,
          type: row.type,
          karat: row.karat || '24K',
          jewelryType: row.jewelry_type || undefined,
          itemName: row.item_name || undefined,
          storeName: row.store_name || undefined,
          weightGrams: Number(row.weight_grams) || 0,
          purchasePrice: Number(row.purchase_price) || 0,
          pricePerGram: Number(row.price_per_gram) || 0,
          currentEstimatedPricePerGram: Number(row.current_estimated_price_per_gram) || undefined,
          purchaseDate: typeof row.purchase_date === 'string' ? row.purchase_date.split('T')[0] : row.purchase_date,
          storageLocation: row.storage_location || '',
          serialNumber: row.serial_number || '',
          notes: row.notes || '',
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const list = state.goldSavings || [];
  if (userId) {
    return list.filter((g) => g.userId === userId || !g.userId);
  }
  return list;
}

export async function saveGoldSavings(item: GoldSavings): Promise<GoldSavings> {
  const now = new Date().toISOString();
  const pricePerGram =
    item.pricePerGram > 0
      ? item.pricePerGram
      : item.weightGrams > 0
      ? Math.round(item.purchasePrice / item.weightGrams)
      : 0;

  const toSave: GoldSavings = {
    ...item,
    id: item.id || `gold-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    pricePerGram,
    createdAt: item.createdAt || now,
    updatedAt: now,
  };

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('gold_savings').upsert({
        id: toSave.id,
        user_id: toSave.userId || null,
        type: toSave.type,
        karat: toSave.karat,
        jewelry_type: toSave.jewelryType || null,
        item_name: toSave.itemName || null,
        store_name: toSave.storeName || null,
        weight_grams: toSave.weightGrams,
        purchase_price: toSave.purchasePrice,
        price_per_gram: toSave.pricePerGram,
        current_estimated_price_per_gram: toSave.currentEstimatedPricePerGram || null,
        purchase_date: toSave.purchaseDate,
        storage_location: toSave.storageLocation || null,
        serial_number: toSave.serialNumber || null,
        notes: toSave.notes || null,
        updated_at: toSave.updatedAt,
      });
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (!state.goldSavings) state.goldSavings = [];
  const idx = state.goldSavings.findIndex((g) => g.id === toSave.id);
  if (idx >= 0) {
    state.goldSavings[idx] = toSave;
  } else {
    state.goldSavings.unshift(toSave);
  }
  saveData(state);
  return toSave;
}

export async function deleteGoldSavings(id: string, userId?: string): Promise<boolean> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('gold_savings').delete().eq('id', id);
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (state.goldSavings) {
    state.goldSavings = state.goldSavings.filter((g) => g.id !== id);
    saveData(state);
  }
  return true;
}

export async function getGoldTransactions(userId?: string): Promise<GoldTransaction[]> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      let query = supabase.from('gold_transactions').select('*').order('date', { ascending: false });
      if (userId) query = query.eq('user_id', userId);
      const { data, error } = await query;
      if (error) {
        markSupabaseError(error);
      } else if (Array.isArray(data)) {
        return data.map((row) => ({
          id: row.id,
          userId: row.user_id,
          goldId: row.gold_id || undefined,
          type: row.type as 'buy' | 'sell',
          goldType: row.gold_type,
          karat: row.karat,
          weightGrams: Number(row.weight_grams) || 0,
          totalPrice: Number(row.total_price) || 0,
          date: typeof row.date === 'string' ? row.date.split('T')[0] : row.date,
          notes: row.notes || '',
          createdAt: row.created_at,
        }));
      }
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  const list = state.goldTransactions || [];
  if (userId) {
    return list.filter((g) => g.userId === userId || !g.userId);
  }
  return list;
}

export async function saveGoldTransaction(tx: GoldTransaction): Promise<GoldTransaction> {
  const now = new Date().toISOString();
  const toSave: GoldTransaction = {
    ...tx,
    id: tx.id || `gtx-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    createdAt: tx.createdAt || now,
  };

  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('gold_transactions').upsert({
        id: toSave.id,
        user_id: toSave.userId || null,
        gold_id: toSave.goldId || null,
        type: toSave.type,
        gold_type: toSave.goldType,
        karat: toSave.karat,
        weight_grams: toSave.weightGrams,
        total_price: toSave.totalPrice,
        date: toSave.date,
        notes: toSave.notes || null,
        created_at: toSave.createdAt,
      });
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (!state.goldTransactions) state.goldTransactions = [];
  const idx = state.goldTransactions.findIndex((g) => g.id === toSave.id);
  if (idx >= 0) {
    state.goldTransactions[idx] = toSave;
  } else {
    state.goldTransactions.unshift(toSave);
  }
  saveData(state);
  return toSave;
}

export async function deleteGoldTransaction(id: string, userId?: string): Promise<boolean> {
  if (hasSupabaseConfig && !isSupabaseTemporarilyDisabled()) {
    try {
      const { error } = await supabase.from('gold_transactions').delete().eq('id', id);
      if (error) markSupabaseError(error);
    } catch (e) {
      markSupabaseError(e);
    }
  }

  const state = ensureDataFile();
  if (state.goldTransactions) {
    state.goldTransactions = state.goldTransactions.filter((g) => g.id !== id);
    saveData(state);
  }
  return true;
}
