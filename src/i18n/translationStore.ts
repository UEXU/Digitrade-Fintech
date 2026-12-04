import { supabase } from '../lib/supabase';
import { cyrb53 } from './hash';

const FLUSH_DELAY_MS = 80;
const MAX_BATCH_SIZE = 40;

type Status = 'pending' | 'resolved' | 'failed';

class TranslationStore {
  private cache = new Map<string, string>();
  private status = new Map<string, Status>();
  private pending = new Set<string>();
  private subscribers = new Set<() => void>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private locale = 'zh';
  private version = 0;

  setLocale(locale: string) {
    const next = locale?.toLowerCase().startsWith('en') ? 'en' : locale;
    if (this.locale !== next) {
      this.locale = next;
      this.notify();
    }
  }

  getLocale() {
    return this.locale;
  }

  get(text: string): string | undefined {
    return this.cache.get(this.cacheKey(text));
  }

  request(text: string) {
    if (this.locale === 'zh' || !text) return;
    const key = this.cacheKey(text);
    if (this.cache.has(key) || this.status.get(key) === 'pending') return;
    this.status.set(key, 'pending');
    this.pending.add(text);
    this.scheduleFlush();
  }

  subscribe = (fn: () => void) => {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  };

  getLocaleSnapshot = () => this.locale;

  getVersion = () => this.version;

  private cacheKey(text: string) {
    return `${this.locale}:${text}`;
  }

  private notify() {
    this.version++;
    this.subscribers.forEach((fn) => fn());
  }

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  private async flush() {
    this.flushTimer = null;
    if (this.pending.size === 0) return;
    if (this.locale === 'zh') {
      this.pending.clear();
      return;
    }

    const targetLocale = this.locale;
    const batch = Array.from(this.pending).slice(0, MAX_BATCH_SIZE);
    batch.forEach((t) => this.pending.delete(t));
    if (this.pending.size > 0) this.scheduleFlush();

    try {
      const hashes = batch.map((t) => cyrb53(t));
      const { data: cached } = await supabase
        .from('translations')
        .select('source_hash, source_text, translated_text')
        .in('source_hash', hashes)
        .eq('locale', targetLocale);

      const hashToRow = new Map<string, { source_text: string; translated_text: string }>();
      cached?.forEach((row: any) => {
        if (row.source_text && row.translated_text) {
          hashToRow.set(row.source_hash, row);
        }
      });

      const missing: string[] = [];
      batch.forEach((source) => {
        const row = hashToRow.get(cyrb53(source));
        const hit = row && row.source_text === source ? row.translated_text : undefined;
        if (hit) {
          this.cache.set(`${targetLocale}:${source}`, hit);
          this.status.set(`${targetLocale}:${source}`, 'resolved');
        } else {
          missing.push(source);
        }
      });

      if (missing.length > 0) {
        // Translated server-side by the `translate` Edge Function, which also
        // writes the cache. The Gemini key never reaches the browser.
        const translations = await this.translateRemote(missing, targetLocale);
        translations.forEach((translated, idx) => {
          const source = missing[idx];
          if (!source) return;
          if (translated) {
            this.cache.set(`${targetLocale}:${source}`, translated);
            this.status.set(`${targetLocale}:${source}`, 'resolved');
          } else {
            this.status.set(`${targetLocale}:${source}`, 'failed');
          }
        });
      }
    } catch (err) {
      console.error('Translation batch failed', err);
      batch.forEach((t) => {
        if (this.status.get(`${targetLocale}:${t}`) === 'pending') {
          this.status.set(`${targetLocale}:${t}`, 'failed');
        }
      });
    }

    this.notify();
  }

  private async translateRemote(texts: string[], targetLocale: string): Promise<(string | null)[]> {
    const { data, error } = await supabase.functions.invoke<{ translations: (string | null)[] }>('translate', {
      body: { texts, locale: targetLocale },
    });
    if (error) throw error;
    if (!data || !Array.isArray(data.translations) || data.translations.length !== texts.length) {
      throw new Error('translate function returned an unexpected response');
    }
    return data.translations;
  }
}

export const translationStore = new TranslationStore();
