import { supabase, assertSupabaseClient, getReadableSupabaseError } from './supabase';
import { Worker, WorkerTask, WorkerAsset } from '../types';

export const getWorkers = async (): Promise<Worker[]> => {
  const client = assertSupabaseClient();
  const { data, error } = await client.from('workers').select('*');
  if (error) {
    throw new Error(getReadableSupabaseError(error, 'Failed to load workers.'));
  }
  return data || [];
};

export const saveWorker = async (worker: Worker): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('workers').upsert(worker);
  if (error) {
    console.warn('Error saving worker:', getReadableSupabaseError(error, 'Failed to save worker.'));
    return false;
  }
  return true;
};

export const deleteWorker = async (id: string): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('workers').delete().eq('id', id);
  if (error) {
    console.warn('Error deleting worker:', getReadableSupabaseError(error, 'Failed to delete worker.'));
    return false;
  }
  return true;
};

export const getTasks = async (): Promise<WorkerTask[]> => {
  const client = assertSupabaseClient();
  const { data, error } = await client.from('worker_tasks').select('*');
  if (error) {
    throw new Error(getReadableSupabaseError(error, 'Failed to load tasks.'));
  }
  
  return (data || []).map((task: any) => {
    try {
      if (task.title && task.title.includes('|||')) {
        const [realTitle, jsonStr] = task.title.split('|||');
        const extra = JSON.parse(jsonStr);
        return { ...task, title: realTitle, ...extra };
      }
    } catch (e) {}
    return task;
  });
};

export const saveTask = async (task: WorkerTask): Promise<boolean> => {
  if (!supabase) return false;
  
  const extraFields = {
    description: task.description,
    videoInstructions: task.videoInstructions,
    attachmentUrl: task.attachmentUrl,
    attachmentName: task.attachmentName,
    proofUrl: task.proofUrl,
    location: task.location,
    priority: task.priority,
    deadline: task.deadline
  };
  
  const titleToSave = `${task.title}|||${JSON.stringify(extraFields)}`;
  
  const payloadToSave = {
    id: task.id,
    title: titleToSave,
    reward: task.reward,
    date: task.date,
    status: task.status,
    assignedTo: task.assignedTo
  };

  const { error } = await supabase.from('worker_tasks').upsert(payloadToSave);
  if (error) {
    console.warn('Error saving task:', getReadableSupabaseError(error, 'Failed to save task.'));
    return false;
  }
  return true;
};

export const deleteTask = async (id: string): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('worker_tasks').delete().eq('id', id);
  if (error) {
    console.warn('Error deleting task:', getReadableSupabaseError(error, 'Failed to delete task.'));
    return false;
  }
  return true;
};

export const getAssets = async (): Promise<WorkerAsset[]> => {
  const client = assertSupabaseClient();
  const { data, error } = await client.from('worker_assets').select('*').order('timestamp', { ascending: false });
  if (error) {
    throw new Error(getReadableSupabaseError(error, 'Failed to load assets.'));
  }
  return data || [];
};

export const saveAsset = async (asset: WorkerAsset): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('worker_assets').upsert(asset);
  if (error) {
    console.warn('Error saving asset:', getReadableSupabaseError(error, 'Failed to save asset.'));
    return false;
  }
  return true;
};

export const deleteAsset = async (id: string): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('worker_assets').delete().eq('id', id);
  if (error) {
    console.warn('Error deleting asset:', getReadableSupabaseError(error, 'Failed to delete asset.'));
    return false;
  }
  return true;
};

export const getClients = async (): Promise<any[]> => {
  const client = assertSupabaseClient();
  const { data, error } = await client.from('clients').select('*').order('created_at', { ascending: false });
  if (error) {
    throw new Error(getReadableSupabaseError(error, 'Failed to load clients.'));
  }
  return data || [];
};

export const saveClient = async (client: any): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('clients').upsert(client);
  if (error) {
    console.warn('Error saving client:', getReadableSupabaseError(error, 'Failed to save client.'));
    return false;
  }
  return true;
};

export const deleteClient = async (id: string): Promise<boolean> => {
  if (!supabase) return false;
  const { error } = await supabase.from('clients').delete().eq('id', id);
  if (error) {
    console.warn('Error deleting client:', getReadableSupabaseError(error, 'Failed to delete client.'));
    return false;
  }
  return true;
};
