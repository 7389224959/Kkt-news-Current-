import { createClient } from '@supabase/supabase-js';

const getEnv = (key: string) => {
  if (typeof process !== 'undefined' && process.env[key]) {
    return process.env[key];
  }
  try {
    // Statically replaceable by Vite
    // @ts-ignore
    if (key === 'VITE_SUPABASE_URL' && typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SUPABASE_URL) {
      // @ts-ignore
      return import.meta.env.VITE_SUPABASE_URL;
    }
    // @ts-ignore
    if (key === 'VITE_SUPABASE_ANON_KEY' && typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SUPABASE_ANON_KEY) {
      // @ts-ignore
      return import.meta.env.VITE_SUPABASE_ANON_KEY;
    }
  } catch (e) {
    // Ignore
  }
  return undefined;
};

const rawSupabaseUrl = (getEnv('VITE_SUPABASE_URL') || getEnv('SUPABASE_URL') || '').trim();
const supabaseUrl = rawSupabaseUrl.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
const supabaseKey = (getEnv('VITE_SUPABASE_ANON_KEY') || getEnv('SUPABASE_ANON_KEY') || '').trim();

if (!supabaseUrl || !supabaseKey || !supabaseUrl.startsWith('http')) {
  console.error('Supabase URL and Anon Key are required and URL must be valid. Please check your environment variables.');
}

export let supabase: any = null;
try {
  if (supabaseUrl && supabaseKey && supabaseUrl.startsWith('http')) {
    supabase = createClient(supabaseUrl, supabaseKey);
  }
} catch(e) {
  console.error('Failed to initialize Supabase client:', e);
}

export const SUPABASE_NOT_CONFIGURED_MESSAGE =
  'Supabase is not configured. Please update VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Settings > Secrets.';

export const SUPABASE_UNREACHABLE_MESSAGE =
  'Unable to reach the Supabase database. Please verify your Supabase project is active and VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY are configured correctly in Settings > Secrets.';

export const isSupabaseConnectionError = (error: unknown): boolean => {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : String(error ?? '');
  return /failed to fetch|networkerror|enotfound|load failed|supabase is not configured|client is not initialized/i.test(
    message
  );
};

export const getReadableSupabaseError = (
  error: unknown,
  fallback: string = 'Failed to load data from the database.'
): string => {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message?: unknown }).message ?? '').trim()
      : String(error ?? '').trim();

  if (/supabase is not configured|client is not initialized/i.test(message)) {
    return SUPABASE_NOT_CONFIGURED_MESSAGE;
  }
  if (/failed to fetch|networkerror|enotfound|load failed/i.test(message)) {
    return SUPABASE_UNREACHABLE_MESSAGE;
  }
  return message || fallback;
};

export const assertSupabaseClient = () => {
  if (!supabase) {
    throw new Error(SUPABASE_NOT_CONFIGURED_MESSAGE);
  }
  return supabase;
};

/**
 * Uploads an image to Supabase Storage and returns the public URL.
 * @param file The file to upload (File object or base64 string)
 * @returns The public URL of the uploaded image
 */
export const uploadImage = async (file: File | Blob | string): Promise<string> => {
  if (!supabase) {
    throw new Error('Supabase client is not initialized. Please configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');
  }
  try {
    let fileBody: any = file;
    let fileName = `image-${Date.now()}.jpg`;
    let contentType = 'image/jpeg';

    if (typeof file === 'string' && file.startsWith('data:')) {
      // Handle base64 string
      const response = await fetch(file);
      const blob = await response.blob();
      fileBody = blob;
      contentType = blob.type;
      const extension = contentType.split('/')[1] || 'jpg';
      fileName = `image-${Date.now()}.${extension}`;
    } else if (file instanceof File) {
      fileName = `${Date.now()}-${file.name}`;
      contentType = file.type;
    }

    const { data, error } = await supabase.storage
      .from('news-images')
      .upload(fileName, fileBody, {
        contentType,
        upsert: true
      });

    if (error) {
      if (error.message?.includes('violates row-level security policy')) {
        console.error('SUPABASE STORAGE ERROR: Row-Level Security (RLS) policy violation.');
        console.info('To fix this, go to your Supabase Dashboard -> Storage -> Buckets -> news-images -> Policies.');
        console.info('Add a policy for "INSERT" that allows "Public" or "Authenticated" users to upload files.');
        // We throw a specific error that can be caught and handled gracefully
        const rlsError = new Error('Storage Permission Denied: Please configure RLS policies for the "news-images" bucket in Supabase.');
        (rlsError as any).isRlsError = true;
        throw rlsError;
      }
      throw error;
    }

    const { data: publicUrlData } = supabase.storage
      .from('news-images')
      .getPublicUrl(data.path);

    return publicUrlData.publicUrl;
  } catch (error) {
    console.error('Error uploading image to Supabase:', error);
    throw error;
  }
};
