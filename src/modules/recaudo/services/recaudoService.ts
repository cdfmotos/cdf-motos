import { db } from '../../../db/db';
import { encolar, guardarEnDexieConCola } from '../../../db/sync/syncQueue';
import { supabase } from '../../../lib/supabase';
import { limpiarPayload } from '../../../utils/sync';
import type { Recaudo, Cliente, RecaudoInsert, RecaudoUpdate } from '../../../db/schema';

export interface ContratoWithCliente {
  id?: number;
  placa: string | null;
  valor_contrato: number;
  cuota_diaria: number;
  fecha_inicio: string;
  tipo_contrato: string;
  cliente_cedula: string | null;
  estado: string | null;
  cliente?: {
    nombres: string;
    apellidos: string;
    cedula: string;
  };
  saldo_pendiente: number | null;
  sin_datos_recientes?: boolean;
}

export interface RecaudoInput {
  contrato_id: number;
  monto_recaudado: number;
  fecha_recaudo: string;
  cuota_diaria_pactada: number;
  tipo_contrato: string;
  usuario_id?: string;
}

export async function getContratoById(contratoId: number, isOnline: boolean): Promise<ContratoWithCliente | null> {
  const contrato = await db.contratos.get(contratoId);
  if (!contrato || contrato.estado !== 'Activo') return null;

  let cliente: Cliente | undefined;
  if (contrato.cliente_cedula) {
    cliente = await db.clientes.where('cedula').equals(contrato.cliente_cedula).first();
  }

  const saldoInfo = await getSaldoPendiente(contratoId, isOnline);

  return {
    id: contrato.id,
    placa: contrato.placa,
    valor_contrato: contrato.valor_contrato,
    cuota_diaria: contrato.cuota_diaria,
    fecha_inicio: contrato.fecha_inicio,
    tipo_contrato: contrato.tipo_contrato,
    cliente_cedula: contrato.cliente_cedula,
    estado: contrato.estado,
    cliente: cliente ? {
      nombres: cliente.nombres,
      apellidos: cliente.apellidos,
      cedula: cliente.cedula,
    } : undefined,
    saldo_pendiente: saldoInfo.saldo,
    sin_datos_recientes: saldoInfo.sinDatosRecientes,
  };
}

// Orden cronológico de recaudos: fecha_recaudo y, dentro del mismo día, created_at
function ordenarCronologicamente<T extends { fecha_recaudo: string; created_at?: string | null }>(recaudos: T[]): T[] {
  return recaudos.sort((a, b) => {
    if (a.fecha_recaudo !== b.fecha_recaudo) {
      return a.fecha_recaudo.localeCompare(b.fecha_recaudo);
    }
    const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
    return timeA - timeB;
  });
}

export async function getSaldoPendiente(contratoId: number, isOnline: boolean): Promise<{ saldo: number | null; sinDatosRecientes: boolean }> {
  const recaudosLocales = await db.recaudo
    .where('contrato_id')
    .equals(contratoId)
    .and(r => !!r.fecha_recaudo && r.nuevo_saldo != null)
    .toArray();

  // 1. Online: el saldo del servidor es la fuente de verdad (Dexie puede tener
  //    huecos). Se descuentan los recaudos locales que aún no llegan al servidor.
  if (isOnline) {
    try {
      const { data, error } = await supabase
        .from('vista_contratos')
        .select('nuevo_saldo, saldo_pendiente')
        .eq('id', contratoId)
        .single();

      const saldoServidor = data ? (data.nuevo_saldo ?? data.saldo_pendiente ?? null) : null;
      if (!error && saldoServidor != null) {
        const montoPendiente = recaudosLocales
          .filter(r => r._sync_status !== 'synced')
          .reduce((sum, r) => sum + (r.monto_recaudado ?? 0), 0);
        return { saldo: saldoServidor - montoPendiente, sinDatosRecientes: false };
      }
    } catch {
      // Sin respuesta del servidor: continuar con los datos locales
    }
  }

  // 2. Offline (o el servidor no respondió): último recaudo local en Dexie
  if (recaudosLocales.length > 0) {
    const ultimo = ordenarCronologicamente(recaudosLocales)[recaudosLocales.length - 1];
    return { saldo: ultimo.nuevo_saldo ?? null, sinDatosRecientes: false };
  }

  return { saldo: null, sinDatosRecientes: true };
}

// Descarga desde Supabase todos los recaudos del contrato y los guarda en Dexie
// como sincronizados. Repara huecos o valores desactualizados de la copia local.
async function refrescarRecaudosContrato(contratoId: number): Promise<void> {
  const PAGE_SIZE = 1000;
  let desde = 0;

  while (true) {
    const { data, error } = await supabase
      .from('recaudo')
      .select('*')
      .eq('contrato_id', contratoId)
      .order('id', { ascending: true })
      .range(desde, desde + PAGE_SIZE - 1);

    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;

    await db.recaudo.bulkPut(data.map(r => ({ ...r, _sync_status: 'synced' as const })));

    if (data.length < PAGE_SIZE) break;
    desde += PAGE_SIZE;
  }
}

export async function getRecaudos(): Promise<Recaudo[]> {
  return await db.recaudo.orderBy('fecha_recaudo').reverse().toArray();
}

export async function getMisRecaudos(usuarioId: string): Promise<Recaudo[]> {
  const all = await db.recaudo.orderBy('fecha_recaudo').reverse().toArray();
  return all.filter(r => r.usuario_id === usuarioId);
}

export async function getRecaudosByContrato(contratoId: number): Promise<Recaudo[]> {
  return await db.recaudo
    .where('contrato_id')
    .equals(contratoId)
    .sortBy('fecha_recaudo');
}

const inFlight = new Set<string>();

export async function createRecaudo(input: RecaudoInput): Promise<{
  success: boolean;
  error?: string;
  localSaved?: boolean;
  recaudo?: Recaudo;
}> {
  const idempotencyKey = `${input.contrato_id}-${input.fecha_recaudo}-${input.monto_recaudado}`;

  if (inFlight.has(idempotencyKey)) {
    return { success: false, error: 'Ya se está procesando un recaudo idéntico' };
  }

  inFlight.add(idempotencyKey);

  try {

    const contrato = await db.contratos.get(input.contrato_id);
    if (!contrato) return { success: false, error: 'Contrato no encontrado' };
    if (contrato.estado !== 'Activo') {
      return { success: false, error: 'Solo se pueden registrar recaudos a contratos activos' };
    }

    const { saldo } = await getSaldoPendiente(input.contrato_id, navigator.onLine);
    const saldoPendiente = saldo ?? contrato.valor_contrato;
    const monto = input.monto_recaudado;
    const cuota = input.cuota_diaria_pactada;
    const nuevoSaldo = saldoPendiente - monto;
    const diasPagados = Math.floor(monto / cuota);
    const abono = Math.max(monto - (cuota * diasPagados), 0);

    const newRecaudo: RecaudoInsert = {
      contrato_id: input.contrato_id,
      monto_recaudado: monto,
      cuota_diaria_pactada: cuota,
      fecha_recaudo: input.fecha_recaudo,
      tipo_contrato: input.tipo_contrato,
      usuario_id: input.usuario_id ?? null,
      numero_recaudo: `TMP-${Date.now()}`,
      saldo_pendiente: saldoPendiente,
      nuevo_saldo: nuevoSaldo,
      dias_pagados: diasPagados,
      abono: abono,
      created_at: new Date().toISOString(),
    };

    if (navigator.onLine) {
      try {
        const { data, error } = await supabase
          .from('recaudo')
          .insert(limpiarPayload(newRecaudo) as any)
          .select()
          .single();

        if (error) {
          const localId = await guardarEnDexieConCola(newRecaudo);
          await recalcularSaldosContrato(input.contrato_id);
          const saved = await db.recaudo.where('_local_id').equals(localId).first();
          window.dispatchEvent(new Event('recaudo-changed'));
          return { success: true, localSaved: true, recaudo: saved };
        }

        // La fila devuelta por Supabase ya trae los saldos correctos (trigger
        // fn_calc_saldos_recaudo). Es la que se imprime: no se recalcula con Dexie.
        const serverRecaudo = { ...data, _sync_status: 'synced' } as Recaudo;
        await db.recaudo.put(serverRecaudo as any);

        try {
          await refrescarRecaudosContrato(input.contrato_id);
          await recalcularSaldosContrato(input.contrato_id);
        } catch (e) {
          console.error('[Recaudo] No se pudo refrescar el historial del contrato:', e);
        }

        window.dispatchEvent(new Event('recaudo-changed'));
        return { success: true, recaudo: serverRecaudo };
      } catch {
        const localId = await guardarEnDexieConCola(newRecaudo);
        await recalcularSaldosContrato(input.contrato_id);
        const saved = await db.recaudo.where('_local_id').equals(localId).first();
        window.dispatchEvent(new Event('recaudo-changed'));
        return { success: true, localSaved: true, recaudo: saved };
      }
    } else {
      const localId = await guardarEnDexieConCola(newRecaudo);
      await recalcularSaldosContrato(input.contrato_id);
      const saved = await db.recaudo.where('_local_id').equals(localId).first();
      window.dispatchEvent(new Event('recaudo-changed'));
      return { success: true, localSaved: true, recaudo: saved };
    }
  } finally {
    inFlight.delete(idempotencyKey);
  }
}

export async function recalcularSaldosContrato(contratoId: number): Promise<void> {
  const contrato = await db.contratos.get(contratoId);
  if (!contrato) return;

  const valorContrato = contrato.valor_contrato;

  const recaudos = await db.recaudo
    .where('contrato_id')
    .equals(contratoId)
    .toArray();

  ordenarCronologicamente(recaudos);

  if (recaudos.length === 0) return;

  let prevNuevoSaldo: number | null = null;

  for (let i = 0; i < recaudos.length; i++) {
    const r = recaudos[i];

    // Las filas sincronizadas tienen los saldos calculados por el servidor:
    // nunca se sobrescriben, solo sirven de ancla para las filas pendientes.
    if (r._sync_status === 'synced') {
      prevNuevoSaldo = r.nuevo_saldo ?? prevNuevoSaldo;
      continue;
    }

    const monto = r.monto_recaudado;
    const cuota = r.cuota_diaria_pactada;

    // El primer pendiente tras una fila sincronizada (o al inicio) conserva el
    // saldo_pendiente con que se creó (viene del servidor si había conexión);
    // los pendientes siguientes se encadenan sobre el anterior.
    const primeroDelTramo = i === 0 || recaudos[i - 1]._sync_status === 'synced';
    const saldoPendiente: number = primeroDelTramo
      ? (r.saldo_pendiente ?? prevNuevoSaldo ?? valorContrato)
      : (prevNuevoSaldo ?? valorContrato);

    const nuevoSaldo = Math.max(saldoPendiente - monto, 0);
    const diasPagados = Math.floor(monto / cuota);
    const abono = Math.max(monto - (cuota * diasPagados), 0);

    prevNuevoSaldo = nuevoSaldo;

    const changes = {
      saldo_pendiente: saldoPendiente,
      nuevo_saldo: nuevoSaldo,
      dias_pagados: diasPagados,
      abono: abono,
    };

    if (
      r.saldo_pendiente !== saldoPendiente ||
      r.nuevo_saldo !== nuevoSaldo ||
      r.dias_pagados !== diasPagados ||
      r.abono !== abono
    ) {
      if (r.id) {
        await db.recaudo.update(r.id, changes);
      } else if (r._local_id) {
        await db.recaudo.where('_local_id').equals(r._local_id).modify(changes);
      }
    }
  }
}

export async function updateRecaudo(id: number, updates: Partial<RecaudoInput>): Promise<RecaudoUpdate> {
  const recaudoExistente = await db.recaudo.get(id);
  if (!recaudoExistente) throw new Error('Recaudo no encontrado');

  const recaudoActualizado: RecaudoUpdate = {
    ...recaudoExistente,
    ...updates,
    _sync_status: 'pending',
  };

  await db.recaudo.put(recaudoActualizado as any);

  await encolar({
    tabla: 'recaudo',
    operacion: 'UPDATE',
    payload: recaudoActualizado,
    pk_value: id,
  });

  await recalcularSaldosContrato(recaudoExistente.contrato_id);

  window.dispatchEvent(new Event('recaudo-changed'));
  return recaudoActualizado;
}

export async function editarMontoRecaudo(id: number, nuevoMonto: number, isAdmin?: boolean): Promise<RecaudoUpdate> {
  const recaudo = await db.recaudo.get(id);
  if (!recaudo) throw new Error('Recaudo no encontrado');

  const isSynced = recaudo._sync_status === 'synced';

  if (isSynced) {
    if (!isAdmin) {
      throw new Error('Solo los administradores pueden editar recaudos ya sincronizados');
    }
    if (!navigator.onLine) {
      throw new Error('Debe estar conectado a internet para editar un recaudo sincronizado');
    }

    // Actualizar directamente en la base de datos remota (Supabase)
    const { error: updateError } = await supabase
      .from('recaudo')
      .update({ monto_recaudado: nuevoMonto } as any)
      .eq('id', id);

    if (updateError) {
      throw new Error(`Error en Supabase: ${updateError.message}`);
    }

    // El trigger en PostgreSQL (trg_recalcular_saldos_update) recalculó todos los recaudos de este contrato.
    // Descargamos todos los recaudos actualizados de este contrato_id para actualizar Dexie localmente.
    const { data: allRecaudos, error: fetchError } = await supabase
      .from('recaudo')
      .select('*')
      .eq('contrato_id', recaudo.contrato_id);

    if (fetchError) {
      console.error('Error al descargar recaudos actualizados:', fetchError);
      throw new Error(`Error al recuperar saldos actualizados del servidor: ${fetchError.message}`);
    }

    if (allRecaudos) {
      for (const r of allRecaudos) {
        await db.recaudo.put({
          ...r,
          _sync_status: 'synced',
        } as any);
      }
    }

    window.dispatchEvent(new Event('recaudo-changed'));

    const finalRecord = await db.recaudo.get(id);
    if (!finalRecord) throw new Error('Error al recuperar el registro actualizado localmente');
    return finalRecord;
  }

  const contrato = await db.contratos.get(recaudo.contrato_id);
  if (!contrato) throw new Error('Contrato no encontrado');

  const { saldo } = await getSaldoPendiente(recaudo.contrato_id, navigator.onLine);
  const saldoPendiente = saldo ?? contrato.valor_contrato;
  const nuevoSaldo = saldoPendiente - nuevoMonto;
  const diasPagados = Math.floor(nuevoMonto / recaudo.cuota_diaria_pactada);
  const abono = Math.max(nuevoMonto - (recaudo.cuota_diaria_pactada * diasPagados), 0);

  const updated: RecaudoUpdate = {
    ...recaudo,
    monto_recaudado: nuevoMonto,
    nuevo_saldo: nuevoSaldo,
    dias_pagados: diasPagados,
    abono: abono,
    _sync_status: 'pending',
  };

  await db.recaudo.put(updated as any);

  await encolar({
    tabla: 'recaudo',
    operacion: 'UPDATE',
    payload: updated,
    pk_value: String(recaudo._local_id ?? id),
  });

  await recalcularSaldosContrato(recaudo.contrato_id);

  window.dispatchEvent(new Event('recaudo-changed'));
  return updated;
}

export async function deleteRecaudo(id: number): Promise<void> {
  const recaudo = await db.recaudo.get(id);
  if (!recaudo) throw new Error('Recaudo no encontrado');

  await db.recaudo.delete(id);

  await encolar({
    tabla: 'recaudo',
    operacion: 'DELETE',
    payload: { id },
    pk_value: id,
  });

  await recalcularSaldosContrato(recaudo.contrato_id);

  window.dispatchEvent(new Event('recaudo-changed'));
}