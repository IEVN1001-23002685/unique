import { Injectable, computed, effect, inject, signal } from '@angular/core';
import {
  Observable,
  catchError,
  concatMap,
  forkJoin,
  from,
  map,
  of,
  reduce,
  tap,
  throwError,
} from 'rxjs';
import { ApiService, ValorParametro } from '../../../core/api/api.service';
import { codigoError, mensajeError } from '../../../core/api/errores';
import { AuthStateService } from '../../../core/auth/auth-state.service';
import { PerfilSesionServicio } from '../../../nucleo/servicios/perfil-sesion-servicio';
import { InventarioServicio } from '../../inventario/servicios/inventario-servicio';
import type { MaterialProveedor } from '../../proveedores/modelos/proveedor';
import { ProveedoresServicio } from '../../proveedores/servicios/proveedores-servicio';
import type {
  Cotizacion,
  DatosRecepcion,
  LineaCotizacion,
  LineaOrdenCompra,
  LineaRequisicion,
  MaterialCompra,
  OrdenCompra,
  Recepcion,
  Requisicion,
  ResultadoRecepcion,
} from '../modelos/compra';

export interface ResultadoGeneracionCotizaciones {
  cantidad: number;
  conAlterno: boolean;
  suficiente: boolean;
  proveedoresSinCoberturaCompleta: string[];
  rechazos?: Array<{ proveedorId: number; mensaje: string }>;
}

export function redondear4(valor: number): number {
  return Math.round((valor + Number.EPSILON) * 10000) / 10000;
}

export function hoyISO(): string {
  return new Date().toISOString().slice(0, 10);
}

interface Pagina<T> {
  items?: T[];
  total?: number;
}

interface RequisicionLineaApi {
  id: number;
  inventario_material_id: number;
  material: string;
  nombre_material: string;
  color: string;
  unidad_base: string;
  cantidad_base_faltante: string;
  cantidad_compra_sugerida: string;
  cantidad_compra_atendida: string;
}

interface RequisicionApi {
  id: number;
  folio: string;
  origen: string;
  orden_produccion_id: number | null;
  estado: string;
  prioridad: string;
  solicitada_por: string | number;
  fecha: string | null;
  notas: string | null;
  /** El listado paginado lo omite; el detalle lo incluye. */
  lineas?: RequisicionLineaApi[];
}

interface CotizacionLineaApi {
  id: number;
  requisicion_linea_id: number;
  cantidad_compra: string;
  precio_unitario_compra: string;
  subtotal: string;
}

interface CotizacionApi {
  id: number;
  /** El documento no define folio para cotización: solo se muestra si Flask lo entrega. */
  folio?: string | null;
  requisicion_id: number;
  proveedor_id: number;
  proveedor: string;
  fecha: string;
  vigencia_hasta: string | null;
  plazo_dias: number;
  estado: string;
  total: string;
  notas: string | null;
  lineas: CotizacionLineaApi[];
}

interface OrdenLineaApi {
  id: number;
  inventario_material_id: number;
  material: string;
  nombre_material: string;
  color: string;
  unidad_compra: string;
  cantidad_compra: string;
  precio_unitario_compra: string;
  subtotal: string;
  cantidad_base_aceptada: string;
}

interface OrdenApi {
  id: number;
  folio: string;
  proveedor_id: number;
  proveedor: string;
  requisicion_id: number | null;
  cotizacion_id: number | null;
  estado: string;
  fecha_emision: string | null;
  fecha_prometida: string | null;
  total: string;
  condiciones_pago: string | null;
  notas: string | null;
  creada_por: string | number;
  lineas: OrdenLineaApi[];
}

interface RecepcionApi {
  id: number;
  folio: string;
  orden_compra_id: number;
  fecha: string;
  recibida_por: string | number;
  documento_proveedor: string | null;
  notas: string | null;
  lineas: {
    id: number;
    orden_compra_linea_id: number;
    peso_kg?: string | null;
    ancho_cm?: string | null;
    largo_m?: string | null;
    cantidad_base_medida: string;
    cantidad_base_aceptada: string;
    cantidad_base_rechazada: string;
    motivo_rechazo: string | null;
  }[];
}

interface ResultadoRecepcionApi {
  recepcion?: RecepcionApi;
  orden_compra?: { id: number; folio: string; estado: string };
}

function listarTodo<T>(
  api: ApiService,
  ruta: string,
  params: Record<string, ValorParametro> = {},
): Observable<T[]> {
  const porPagina = 100;
  const maxPaginas = 100;
  const pedir = (pagina: number, previos: T[]): Observable<T[]> =>
    api
      .get<Pagina<T>>(ruta, { params: { ...params, pagina, por_pagina: porPagina } })
      .pipe(
        concatMap((respuesta) => {
          const recibidos = respuesta.items ?? [];
          const items = [...previos, ...recibidos];
          // Corte defensivo: si Flask ignora la paginación, no se entra en un bucle.
          if (
            recibidos.length === 0 ||
            items.length >= (respuesta.total ?? 0) ||
            pagina >= maxPaginas
          ) {
            return of(items);
          }
          return pedir(pagina + 1, items);
        }),
      );
  return pedir(1, []);
}

function codigoColor(color: string | null): string {
  const normalizado = (color ?? '').trim().toLocaleLowerCase('es-MX');
  if (normalizado.startsWith('bl')) {
    return 'BL';
  }
  if (normalizado.startsWith('ne')) {
    return 'NG';
  }
  if (normalizado.startsWith('gr')) {
    return 'GR';
  }
  return 'NA';
}

/** M14 contra la API: Flask genera folios, lotes, mermas y movimientos. */
@Injectable({ providedIn: 'root' })
export class ComprasServicio {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthStateService);
  private readonly perfilSesion = inject(PerfilSesionServicio);
  private readonly proveedores = inject(ProveedoresServicio);
  private readonly inventario = inject(InventarioServicio);

  private readonly listaRequisiciones = signal<Requisicion[]>([]);
  private readonly listaCotizaciones = signal<Cotizacion[]>([]);
  private readonly listaOrdenes = signal<OrdenCompra[]>([]);
  private readonly listaRecepciones = signal<Recepcion[]>([]);
  private readonly listaMateriales = signal<MaterialCompra[]>([]);
  private readonly cargandoInterno = signal(false);
  private readonly errorCargaInterno = signal('');
  private readonly errorDetalleInterno = signal('');
  private readonly limitacionOrdenesInterno = signal('');
  /** Una sola clave por intento de recepción: reintentar no debe duplicar el lote. */
  private claveRecepcion: string | null = null;

  readonly requisiciones = this.listaRequisiciones.asReadonly();
  readonly cotizaciones = this.listaCotizaciones.asReadonly();
  readonly ordenes = this.listaOrdenes.asReadonly();
  readonly recepciones = this.listaRecepciones.asReadonly();
  readonly materiales = computed(() => this.listaMateriales().filter((material) => material.id > 0));
  readonly proveedoresDisponibles = computed(() =>
    this.proveedores.proveedores().filter((proveedor) => proveedor.estatus !== 'INACTIVO'),
  );
  readonly cargado = signal(false);
  readonly cargando = this.cargandoInterno.asReadonly();
  /** Una lista vacía no debe confundirse con un fallo de carga. */
  readonly errorCarga = this.errorCargaInterno.asReadonly();
  readonly errorDetalle = this.errorDetalleInterno.asReadonly();
  /**
   * §9 solo documenta GET /ordenes-compra para Administrador, pero §10 permite
   * /recepciones a Operativo. Si Flask rechaza la consulta, se conservan las demás
   * listas y se explica la limitación en pantalla en lugar de fingir que no hay órdenes.
   */
  readonly limitacionOrdenes = this.limitacionOrdenesInterno.asReadonly();

  /**
   * §9 permite requisiciones para Administrador y Operativo, pero §10 reserva
   * /compras al Administrador. El rol sale del token real; Flask es la autoridad definitiva.
   */
  readonly puedeGestionarCompras = computed(() =>
    this.auth.puede(['ADMIN']),
  );
  readonly puedeRecibir = computed(() =>
    this.auth.puede(['ADMIN', 'OPERATIVO']),
  );

  constructor() {
    effect(() => {
      if (this.puedeRecibir()) {
        this.recargar().subscribe();
      }
    });
  }

  recargar(): Observable<void> {
    this.cargandoInterno.set(true);
    this.errorCargaInterno.set('');
    this.errorDetalleInterno.set('');
    this.limitacionOrdenesInterno.set('');
    // Las cotizaciones son de Administrador. Las órdenes se piden también para
    // Operativo porque necesita seleccionar una antes de registrar la recepción.
    const conCompras = this.puedeGestionarCompras();
    const ordenes = listarTodo<OrdenApi>(this.api, '/ordenes-compra').pipe(
      catchError((error: unknown) => {
        this.limitacionOrdenesInterno.set(
          `${mensajeError(error, 'Flask no autorizó la consulta de órdenes')}. ` +
            '§9 documenta GET /ordenes-compra solo para Administrador: confirma con Flask ' +
            'cómo obtiene el Operativo la orden que va a recibir.',
        );
        return of([] as OrdenApi[]);
      }),
    );
    return forkJoin({
      requisiciones: listarTodo<RequisicionApi>(this.api, '/requisiciones'),
      cotizaciones: conCompras ? listarTodo<CotizacionApi>(this.api, '/cotizaciones') : of([]),
      ordenes,
    }).pipe(
      tap(({ requisiciones, cotizaciones, ordenes }) => {
        const materiales = this.materialesDeM15();
        this.listaMateriales.set(materiales);
        this.listaRequisiciones.set(requisiciones.map((fila) => this.adaptarRequisicion(fila)));
        this.listaCotizaciones.set(cotizaciones.map((fila) => this.adaptarCotizacion(fila)));
        this.listaOrdenes.set(ordenes.map((fila) => this.adaptarOrden(fila)));
        const falloProveedores =
          this.proveedores.errorCarga() || this.proveedores.errorDetalle();
        if (falloProveedores) {
          this.errorDetalleInterno.set(
            `Los pedidos se cargaron, pero faltaron precios o plazos de Proveedores: ${falloProveedores}`,
          );
        }
      }),
      catchError((error: unknown) => {
        this.errorCargaInterno.set(
          mensajeError(error, 'No fue posible cargar pedidos, cotizaciones u órdenes desde Flask.'),
        );
        this.listaRequisiciones.set([]);
        this.listaCotizaciones.set([]);
        this.listaOrdenes.set([]);
        this.listaMateriales.set([]);
        return of(undefined);
      }),
      tap(() => {
        this.cargandoInterno.set(false);
        this.cargado.set(true);
      }),
      map(() => undefined),
    );
  }

  obtenerMaterial(id: number): MaterialCompra | undefined {
    return this.listaMateriales().find((material) => material.id === id);
  }

  proveedorNombre(id: number): string {
    return this.proveedores.obtenerPorId(id)?.nombreComercial ?? 'Proveedor no disponible';
  }

  condicionesProveedor(id: number): string {
    return this.proveedores.obtenerPorId(id)?.condicionesPago ?? 'Contado';
  }

  coberturaMaterial(materialId: number): (MaterialProveedor & { proveedorId: number })[] {
    const opciones: (MaterialProveedor & { proveedorId: number })[] = [];
    for (const proveedor of this.proveedores.proveedores()) {
      if (proveedor.estatus === 'INACTIVO') {
        continue;
      }
      for (const material of proveedor.materiales) {
        if (
          material.activo &&
          material.materialId === materialId &&
          !this.vigenciaVencida(material.vigenciaHasta)
        ) {
          opciones.push({ ...material, proveedorId: proveedor.id });
        }
      }
    }
    return opciones;
  }

  private vigenciaVencida(vigenciaHasta: string | null): boolean {
    if (!vigenciaHasta) {
      return false;
    }
    return vigenciaHasta < hoyISO();
  }

  /**
   * Candidatos que pueden cotizar TODA la requisición. Flask rechaza con
   * PROVEEDOR_NO_SURTE_MATERIAL cuando falta aunque sea una línea del material.
   */
  private proveedoresCotizables(requisicion: Requisicion): Array<{
    proveedorId: number;
    plazo: number;
    lineas: CotizacionLineaApi[];
  }> {
    const materialIds = [...new Set(requisicion.lineas.map((linea) => linea.materialId))];
    const candidatos: Array<{ proveedorId: number; plazo: number; lineas: CotizacionLineaApi[] }> =
      [];
    for (const proveedor of this.proveedores.proveedores()) {
      if (proveedor.estatus === 'INACTIVO') {
        continue;
      }
      const coberturaPorMaterial = new Map<number, MaterialProveedor>();
      for (const material of proveedor.materiales) {
        if (
          material.activo &&
          !this.vigenciaVencida(material.vigenciaHasta) &&
          materialIds.includes(material.materialId)
        ) {
          coberturaPorMaterial.set(material.materialId, material);
        }
      }
      if (materialIds.some((id) => !coberturaPorMaterial.has(id))) {
        continue;
      }
      let plazo = 7;
      const lineas: CotizacionLineaApi[] = [];
      for (const lineaReq of requisicion.lineas) {
        const opcion = coberturaPorMaterial.get(lineaReq.materialId);
        if (!opcion) {
          continue;
        }
        const cantidad = Math.max(lineaReq.cantidadCompraSugerida, opcion.minimoCompra);
        plazo = Math.min(plazo, opcion.plazoDias);
        lineas.push({
          id: 0,
          requisicion_linea_id: lineaReq.id,
          cantidad_compra: String(redondear4(cantidad)),
          precio_unitario_compra: String(opcion.precioCompra),
          subtotal: String(redondear4(cantidad * opcion.precioCompra)),
        });
      }
      if (lineas.length === requisicion.lineas.length) {
        candidatos.push({ proveedorId: proveedor.id, plazo, lineas });
      }
    }
    return candidatos.sort((a, b) => {
      const aPrincipal = this.esProveedorPrincipalDeTodos(a.proveedorId, materialIds) ? 1 : 0;
      const bPrincipal = this.esProveedorPrincipalDeTodos(b.proveedorId, materialIds) ? 1 : 0;
      return bPrincipal - aPrincipal;
    });
  }

  private esProveedorPrincipalDeTodos(proveedorId: number, materialIds: number[]): boolean {
    return materialIds.every((materialId) =>
      this.coberturaMaterial(materialId).some(
        (opcion) => opcion.proveedorId === proveedorId && opcion.esPrincipal,
      ),
    );
  }

  private proveedoresConCoberturaParcial(materialIds: number[]): string[] {
    return this.proveedores
      .proveedores()
      .filter((proveedor) => proveedor.estatus !== 'INACTIVO')
      .filter((proveedor) => {
        const cubiertos = materialIds.filter((materialId) =>
          proveedor.materiales.some(
            (material) =>
              material.activo &&
              !this.vigenciaVencida(material.vigenciaHasta) &&
              material.materialId === materialId,
          ),
        ).length;
        return cubiertos > 0 && cubiertos < materialIds.length;
      })
      .map((proveedor) => proveedor.nombreComercial);
  }

  private mensajeCotizacionRechazada(error: unknown): string {
    const detalle = (error as { error?: { detalle?: unknown } })?.error?.detalle;
    if (Array.isArray(detalle) && detalle.length > 0) {
      const ids = detalle.filter((valor): valor is number => typeof valor === 'number');
      if (ids.length > 0) {
        const nombres = ids
          .map((id) => this.obtenerMaterial(id)?.nombre ?? `material ${id}`)
          .join(', ');
        return `No surte todos los materiales de la requisición: ${nombres}.`;
      }
    }
    return mensajeError(error, 'Flask rechazó la cotización para este proveedor.');
  }

  cantidadPresentaciones(materialId: number, faltanteBase: number): number {
    const material = this.obtenerMaterial(materialId);
    if (!material || !(faltanteBase > 0)) {
      return 0;
    }
    return Math.max(material.minimoCompra, Math.ceil(faltanteBase / material.factorPresentacion));
  }

  basePresentaciones(materialId: number, presentaciones: number): number {
    const material = this.obtenerMaterial(materialId);
    return material ? redondear4(presentaciones * material.factorPresentacion) : 0;
  }

  obtenerRequisicion(id: number): Requisicion | undefined {
    return this.requisiciones().find((requisicion) => requisicion.id === id);
  }

  /**
   * El listado paginado no incluye líneas. El formulario de edición debe pedir
   * el detalle para no abrir con un FormArray vacío.
   */
  cargarRequisicion(id: number): Observable<Requisicion> {
    return this.api.get<RequisicionApi>(`/requisiciones/${id}`).pipe(
      map((fila) => this.adaptarRequisicion(fila)),
      tap((requisicion) => {
        this.listaRequisiciones.update((actuales) => {
          const indice = actuales.findIndex((item) => item.id === requisicion.id);
          if (indice === -1) {
            return [...actuales, requisicion];
          }
          const copia = [...actuales];
          copia[indice] = requisicion;
          return copia;
        });
      }),
      catchError((error: unknown) => {
        if (codigoError(error) !== 'REQUISICION_NO_ENCONTRADA') {
          this.errorDetalleInterno.set(
            mensajeError(
              error,
              'No fue posible cargar el detalle de la requisición desde Flask.',
            ),
          );
        }
        return throwError(() => error);
      }),
    );
  }

  guardarRequisicion(datos: Requisicion): Observable<Requisicion> {
    const idsMaterial = datos.lineas.map((linea) =>
      this.inventarioMaterialId(linea.materialId, linea.color),
    );
    if (idsMaterial.some((id) => id === 0)) {
      return throwError(
        () => new Error('Hay líneas sin correspondencia en el inventario de materia prima.'),
      );
    }
    const cuerpo = {
      origen: datos.origen,
      orden_produccion_id: this.idOrdenDeProduccion(datos.ordenProduccion),
      prioridad: datos.prioridad,
      notas: datos.notas,
      lineas: datos.lineas.map((linea, indice) => ({
        inventario_material_id: idsMaterial[indice],
        cantidad_base_faltante: redondear4(linea.cantidadBaseFaltante),
      })),
    };
    const peticion =
      datos.id === 0
        ? this.api.post<RequisicionApi>('/requisiciones', cuerpo)
        : this.api.patch<RequisicionApi>(`/requisiciones/${datos.id}`, {
            ...cuerpo,
            lineas: datos.lineas.map((linea, indice) => ({
              id: linea.id || undefined,
              inventario_material_id: idsMaterial[indice],
              cantidad_base_faltante: redondear4(linea.cantidadBaseFaltante),
            })),
          });
    return peticion.pipe(
      concatMap((respuesta) => this.recargar().pipe(map(() => respuesta))),
      map((respuesta) => this.obtenerRequisicion(respuesta.id) as Requisicion),
    );
  }

  cancelarRequisicion(id: number): Observable<void> {
    return this.api.delete(`/requisiciones/${id}`).pipe(
      concatMap(() => this.recargar()),
      map(() => undefined),
    );
  }

  /**
   * Flask exige que el proveedor surta TODOS los materiales de la requisición
   * (PROVEEDOR_NO_SURTE_MATERIAL). Solo se envían cotizaciones a proveedores con
   * cobertura completa; los rechazos puntuales se reportan sin tumbar el comparador.
   */
  generarCotizaciones(requisicionId: number): Observable<ResultadoGeneracionCotizaciones | null> {
    const requisicion = this.obtenerRequisicion(requisicionId);
    if (!requisicion || requisicion.lineas.length === 0 || requisicion.estado === 'CANCELADA') {
      return of(null);
    }

    const materialIds = [...new Set(requisicion.lineas.map((linea) => linea.materialId))];
    const candidatos = this.proveedoresCotizables(requisicion);
    const conAlterno = materialIds.some((id) => this.coberturaMaterial(id).length > 1);
    if (candidatos.length === 0) {
      return of({
        cantidad: 0,
        conAlterno,
        suficiente: false,
        proveedoresSinCoberturaCompleta: this.proveedoresConCoberturaParcial(materialIds),
      });
    }

    return from(candidatos).pipe(
      concatMap((candidato) =>
        this.api
          .post('/requisiciones/' + requisicionId + '/cotizaciones', {
            proveedor_id: candidato.proveedorId,
            plazo_dias: candidato.plazo,
            vigencia_hasta: null,
            notas: 'Cotización comparativa generada desde la requisición.',
            lineas: candidato.lineas.map((linea) => ({
              requisicion_linea_id: linea.requisicion_linea_id,
              cantidad_compra: linea.cantidad_compra,
              precio_unitario_compra: linea.precio_unitario_compra,
            })),
          })
          .pipe(
            map(() => ({ ok: true as const, proveedorId: candidato.proveedorId })),
            catchError((error: unknown) =>
              of({
                ok: false as const,
                proveedorId: candidato.proveedorId,
                mensaje: this.mensajeCotizacionRechazada(error),
              }),
            ),
          ),
      ),
      reduce(
        (acumulado, resultado) => {
          if (resultado.ok) {
            acumulado.creadas += 1;
          } else {
            acumulado.rechazos.push({
              proveedorId: resultado.proveedorId,
              mensaje: resultado.mensaje,
            });
          }
          return acumulado;
        },
        {
          creadas: 0,
          rechazos: [] as Array<{ proveedorId: number; mensaje: string }>,
        },
      ),
      concatMap((resultado) =>
        this.recargar().pipe(
          map(() => {
            const cantidad = this.cotizaciones().filter(
              (item) => item.requisicionId === requisicionId,
            ).length;
            if (cantidad === 0) {
              return {
                cantidad: 0,
                conAlterno,
                suficiente: false,
                proveedoresSinCoberturaCompleta: this.proveedoresConCoberturaParcial(materialIds),
                rechazos: resultado.rechazos,
              } satisfies ResultadoGeneracionCotizaciones;
            }
            return {
              cantidad,
              conAlterno,
              suficiente: !conAlterno || cantidad >= 2,
              proveedoresSinCoberturaCompleta: this.proveedoresConCoberturaParcial(materialIds),
              rechazos: resultado.rechazos,
            } satisfies ResultadoGeneracionCotizaciones;
          }),
        ),
      ),
    );
  }

  elegirCotizacion(cotizacionId: number): Observable<OrdenCompra | null> {
    return this.api.post<OrdenApi>(`/cotizaciones/${cotizacionId}/elegir`, {}).pipe(
      concatMap((respuesta) => this.recargar().pipe(map(() => respuesta))),
      map((respuesta) => this.obtenerOrden(respuesta.id) ?? null),
    );
  }

  /** Compra urgente: orden directa a un proveedor con cobertura completa de la requisición. */
  emitirOrdenDirecta(requisicionId: number): Observable<OrdenCompra | null> {
    const requisicion = this.obtenerRequisicion(requisicionId);
    if (!requisicion || requisicion.estado === 'CANCELADA') {
      return of(null);
    }
    const candidatos = this.proveedoresCotizables(requisicion);
    const candidato = candidatos[0];
    if (!candidato) {
      const materialIds = [...new Set(requisicion.lineas.map((linea) => linea.materialId))];
      const parciales = this.proveedoresConCoberturaParcial(materialIds);
      return throwError(
        () =>
          new Error(
            parciales.length > 0
              ? `Ningún proveedor cubre completa la requisición. Cobertura parcial: ${parciales.join(', ')}. Registra proveedores que surtan todos los materiales o emite órdenes separadas cuando Flask lo soporte.`
              : 'No hay proveedor activo con catálogo vigente que cubra todos los materiales de la requisición.',
          ),
      );
    }

    const lineas: LineaOrdenCompra[] = [];
    const idsMaterial: number[] = [];
    for (const lineaReq of requisicion.lineas) {
      const opcion = this.coberturaMaterial(lineaReq.materialId).find(
        (item) => item.proveedorId === candidato.proveedorId,
      );
      if (!opcion) {
        return throwError(
          () => new Error('La cobertura del proveedor seleccionado cambió; recarga e intenta de nuevo.'),
        );
      }
      const idMaterial = this.inventarioMaterialId(lineaReq.materialId, lineaReq.color);
      if (idMaterial === 0) {
        return throwError(
          () =>
            new Error(
              `Hay materiales por color sin correspondencia en el inventario de materia prima (${this.obtenerMaterial(lineaReq.materialId)?.nombre ?? 'material ' + lineaReq.materialId}${lineaReq.color ? ' · ' + lineaReq.color : ''}).`,
            ),
        );
      }
      const cantidad = Math.max(lineaReq.cantidadCompraSugerida, opcion.minimoCompra);
      lineas.push({
        id: 0,
        materialId: lineaReq.materialId,
        cantidadCompra: cantidad,
        cantidadBasePedida: this.basePresentaciones(lineaReq.materialId, cantidad),
        precioUnitarioCompra: opcion.precioCompra,
        subtotal: redondear4(cantidad * opcion.precioCompra),
        cantidadBaseAceptada: 0,
      });
      idsMaterial.push(idMaterial);
    }
    if (lineas.length === 0 || candidato.proveedorId === 0) {
      return of(null);
    }
    if (idsMaterial.some((id) => id === 0)) {
      return throwError(
        () => new Error('Hay materiales sin correspondencia en el inventario de materia prima.'),
      );
    }
    return this.api
      .post<OrdenApi>('/ordenes-compra', {
        proveedor_id: candidato.proveedorId,
        requisicion_id: requisicion.id,
        condiciones_pago: this.condicionesProveedor(candidato.proveedorId),
        notas: 'Orden directa al proveedor con cobertura completa de la requisición.',
        lineas: lineas.map((linea, indice) => ({
          inventario_material_id: idsMaterial[indice],
          cantidad_compra: linea.cantidadCompra,
          precio_unitario_compra: linea.precioUnitarioCompra,
        })),
      })
      .pipe(
        concatMap((orden) =>
          this.api
            .post<OrdenApi>(`/ordenes-compra/${orden.id}/emitir`, {})
            .pipe(map(() => orden)),
        ),
        concatMap((respuesta) => this.recargar().pipe(map(() => respuesta))),
        map((respuesta) => this.obtenerOrden(respuesta.id) ?? null),
      );
  }

  obtenerOrden(id: number): OrdenCompra | undefined {
    return this.ordenes().find((orden) => orden.id === id);
  }

  guardarOrden(orden: OrdenCompra): Observable<OrdenCompra | null> {
    const idsMaterial = orden.lineas.map((linea) =>
      this.inventarioMaterialId(
        linea.materialId,
        this.colorDeRequisicion(orden.requisicionId, linea.materialId),
      ),
    );
    if (idsMaterial.some((id) => id === 0)) {
      return throwError(
        () => new Error('Hay materiales sin correspondencia en el inventario de materia prima.'),
      );
    }
    const cuerpo = {
      proveedor_id: orden.proveedorId,
      requisicion_id: orden.requisicionId,
      fecha_prometida: orden.fechaPrometida,
      condiciones_pago: orden.condicionesPago,
      notas: orden.notas,
      lineas: orden.lineas.map((linea, indice) => ({
        inventario_material_id: idsMaterial[indice],
        cantidad_compra: linea.cantidadCompra,
        precio_unitario_compra: linea.precioUnitarioCompra,
      })),
    };
    const peticion =
      orden.id === 0
        ? this.api.post<OrdenApi>('/ordenes-compra', cuerpo)
        : this.api.patch<OrdenApi>(`/ordenes-compra/${orden.id}`, {
            proveedor_id: orden.proveedorId,
            fecha_prometida: orden.fechaPrometida,
            condiciones_pago: orden.condicionesPago,
            notas: orden.notas,
            lineas: cuerpo.lineas,
          });
    return peticion.pipe(
      concatMap((respuesta) => this.recargar().pipe(map(() => respuesta))),
      map((respuesta) => this.obtenerOrden(respuesta.id) ?? null),
    );
  }

  emitirOrden(id: number): Observable<void> {
    return this.api.post(`/ordenes-compra/${id}/emitir`, {}).pipe(
      concatMap(() => this.recargar()),
      map(() => undefined),
    );
  }

  cancelarOrden(id: number): Observable<void> {
    return this.api.post(`/ordenes-compra/${id}/cancelar`, { motivo: 'Cancelada desde compras' }).pipe(
      concatMap(() => this.recargar()),
      map(() => undefined),
    );
  }

  eliminarOrden(id: number): Observable<'eliminado' | 'no-permitido'> {
    const orden = this.obtenerOrden(id);
    if (!orden || orden.estado !== 'BORRADOR') {
      return of('no-permitido' as const);
    }
    return this.api.delete(`/ordenes-compra/${id}`).pipe(
      concatMap(() => this.recargar()),
      map(() => 'eliminado' as const),
    );
  }

  descargarOrdenPdf(id: number): Observable<Blob> {
    return this.api.getBlob(`/ordenes-compra/${id}/pdf`);
  }

  retrasada(orden: OrdenCompra): boolean {
    if (!orden.fechaPrometida || ['RECIBIDA', 'CANCELADA'].includes(orden.estado)) {
      return false;
    }
    return new Date(`${orden.fechaPrometida}T23:59:59`) < new Date();
  }

  /** POST /recepciones con Idempotency-Key estable por intento; Flask crea lotes y mermas. */
  registrarRecepcion(datos: DatosRecepcion): Observable<ResultadoRecepcion | null> {
    const orden = this.obtenerOrden(datos.ordenCompraId);
    if (!orden || ['BORRADOR', 'CANCELADA', 'RECIBIDA'].includes(orden.estado)) {
      return of(null);
    }
    return this.api
      .post<ResultadoRecepcionApi>(
        '/recepciones',
        {
          orden_compra_id: datos.ordenCompraId,
          cerrar_con_faltante: datos.cerrarConFaltante,
          documento_proveedor: datos.documentoProveedor.trim() || null,
          notas: datos.notas.trim() || null,
          lineas: datos.lineas.map((linea) => ({
            orden_compra_linea_id: linea.ordenCompraLineaId,
            cantidad_base_medida: redondear4(linea.cantidadBaseMedida),
            cantidad_base_aceptada: redondear4(linea.cantidadBaseAceptada),
            cantidad_base_rechazada: redondear4(linea.cantidadBaseRechazada),
            peso_kg: linea.pesoKg,
            ancho_cm: linea.anchoCm,
            largo_m: linea.largoM,
            motivo_rechazo: linea.motivoRechazo,
          })),
        },
        { idempotencyKey: this.claveIdempotenciaRecepcion() },
      )
      .pipe(
        concatMap((respuesta) => this.recargar().pipe(map(() => respuesta))),
        map((respuesta) => {
          if (!respuesta?.recepcion) {
            return null;
          }
          const recepcion = this.adaptarRecepcion(respuesta.recepcion);
          this.listaRecepciones.update((actuales) => [
            recepcion,
            ...actuales.filter((item) => item.id !== recepcion.id),
          ]);
          this.reiniciarIdempotencia();
          return {
            recepcion,
            estadoOrden: (respuesta.orden_compra?.estado ?? orden.estado) as ResultadoRecepcion['estadoOrden'],
          };
        }),
      );
  }

  /** Se llama al cambiar de orden: cada orden necesita su propio intento. */
  reiniciarIdempotencia(): void {
    this.claveRecepcion = null;
  }

  private claveIdempotenciaRecepcion(): string {
    this.claveRecepcion ??= this.nuevaClaveIdempotencia();
    return this.claveRecepcion;
  }

  private nuevaClaveIdempotencia(): string {
    return globalThis.crypto?.randomUUID?.() ?? `rec-${Date.now()}-${Math.random()}`;
  }

  private materialesDeM15(): MaterialCompra[] {
    return this.inventario
      .materiales()
      .filter((material) => material.activo)
      .map((material) => {
        const cobertura = this.coberturaMaterial(material.id);
        return {
          id: material.id,
          codigo: material.codigo,
          nombre: material.nombre,
          categoria: material.categoria,
          color: null,
          unidadBase: material.unidadBase,
          presentacion: material.unidadCompra,
          unidadPresentacion: material.unidadCompra,
          factorPresentacion: material.factorCompraBase,
          minimoCompra: cobertura.reduce((minimo, linea) => Math.min(minimo, linea.minimoCompra), 1),
        };
      });
  }

  private idOrdenDeProduccion(texto: string | null): number | null {
    if (!texto) {
      return null;
    }
    const coincidencia = texto.match(/(\d+)\s*$/);
    const id = coincidencia ? Number(coincidencia[1]) : 0;
    // No fabricar una llave foránea con el 0 que queda al no encontrar coincidencia.
    return id > 0 ? id : null;
  }

  /**
   * Un material por color no puede resolverse con un color arbitrario: eso cambiaría
   * el lote, el PEPS y la merma. Solo se acepta un candidato único cuando el material
   * no tiene variantes de color (NA).
   */
  private inventarioMaterialId(materialId: number, color: string | null): number {
    const codigo = codigoColor(color);
    const vistas = this.inventario.vistas().filter((vista) => vista.material.id === materialId);
    const coincidencia = vistas.find((vista) => vista.color === codigo);
    if (coincidencia) {
      return coincidencia.id;
    }
    return vistas.length === 1 ? vistas[0].id : 0;
  }

  private colorDeRequisicion(requisicionId: number | null, materialId: number): string | null {
    if (requisicionId === null) {
      return null;
    }
    return (
      this.obtenerRequisicion(requisicionId)?.lineas.find((linea) => linea.materialId === materialId)
        ?.color ?? null
    );
  }

  private materialIdDe(inventarioMaterialId: number): number {
    return (
      this.inventario.vistas().find((vista) => vista.id === inventarioMaterialId)?.material.id ?? 0
    );
  }

  private factorDe(inventarioMaterialId: number): number {
    return (
      this.inventario.vistas().find((vista) => vista.id === inventarioMaterialId)?.material
        .factorCompraBase ?? 1
    );
  }

  private adaptarRequisicion(fila: RequisicionApi): Requisicion {
    return {
      id: fila.id,
      folio: fila.folio,
      origen: fila.origen as Requisicion['origen'],
      ordenProduccion:
        fila.orden_produccion_id === null ? null : `OP-${fila.orden_produccion_id}`,
      fecha: fila.fecha ?? '',
      estado: fila.estado as Requisicion['estado'],
      prioridad: fila.prioridad as Requisicion['prioridad'],
      solicitadaPor: String(fila.solicitada_por ?? ''),
      notas: fila.notas,
      lineas: (fila.lineas ?? []).map(
        (linea): LineaRequisicion => ({
          id: linea.id,
          materialId: this.materialIdDe(linea.inventario_material_id),
          color: linea.color,
          cantidadBaseFaltante: Number(linea.cantidad_base_faltante),
          cantidadCompraSugerida: Number(linea.cantidad_compra_sugerida),
          cantidadCompraAtendida: Number(linea.cantidad_compra_atendida),
        }),
      ),
    };
  }

  private adaptarCotizacion(fila: CotizacionApi): Cotizacion {
    return {
      id: fila.id,
      // El documento no define folio de cotización: nunca se inventa en el cliente.
      folio: fila.folio ?? '',
      requisicionId: fila.requisicion_id,
      proveedorId: fila.proveedor_id,
      fecha: fila.fecha,
      vigenciaHasta: fila.vigencia_hasta,
      plazoDias: Number(fila.plazo_dias),
      estado: fila.estado as Cotizacion['estado'],
      total: Number(fila.total),
      notas: fila.notas,
      lineas: (fila.lineas ?? []).map(
        (linea): LineaCotizacion => ({
          id: linea.id,
          requisicionLineaId: linea.requisicion_linea_id,
          cantidadCompra: Number(linea.cantidad_compra),
          precioUnitarioCompra: Number(linea.precio_unitario_compra),
          subtotal: Number(linea.subtotal),
        }),
      ),
    };
  }

  private adaptarOrden(fila: OrdenApi): OrdenCompra {
    return {
      id: fila.id,
      folio: fila.folio,
      proveedorId: fila.proveedor_id,
      requisicionId: fila.requisicion_id,
      cotizacionId: fila.cotizacion_id,
      estado: fila.estado as OrdenCompra['estado'],
      fechaEmision: fila.fecha_emision,
      fechaPrometida: fila.fecha_prometida,
      total: Number(fila.total),
      condicionesPago: fila.condiciones_pago ?? this.condicionesProveedor(fila.proveedor_id),
      notas: fila.notas,
      creadaPor: String(fila.creada_por ?? ''),
      lineas: (fila.lineas ?? []).map(
        (linea): LineaOrdenCompra => ({
          id: linea.id,
          materialId: this.materialIdDe(linea.inventario_material_id),
          cantidadCompra: Number(linea.cantidad_compra),
          cantidadBasePedida: redondear4(
            Number(linea.cantidad_compra) * this.factorDe(linea.inventario_material_id),
          ),
          precioUnitarioCompra: Number(linea.precio_unitario_compra),
          subtotal: Number(linea.subtotal),
          cantidadBaseAceptada: Number(linea.cantidad_base_aceptada),
        }),
      ),
    };
  }

  private adaptarRecepcion(fila: RecepcionApi): Recepcion {
    return {
      id: fila.id,
      folio: fila.folio,
      ordenCompraId: fila.orden_compra_id,
      fecha: fila.fecha,
      recibidaPor: String(fila.recibida_por ?? ''),
      documentoProveedor: fila.documento_proveedor,
      notas: fila.notas,
      lineas: (fila.lineas ?? []).map((linea) => ({
        id: linea.id,
        ordenCompraLineaId: linea.orden_compra_linea_id,
        pesoKg: linea.peso_kg === null || linea.peso_kg === undefined ? null : Number(linea.peso_kg),
        anchoCm: linea.ancho_cm === null || linea.ancho_cm === undefined ? null : Number(linea.ancho_cm),
        largoM: linea.largo_m === null || linea.largo_m === undefined ? null : Number(linea.largo_m),
        cantidadBaseMedida: Number(linea.cantidad_base_medida),
        cantidadBaseAceptada: Number(linea.cantidad_base_aceptada),
        cantidadBaseRechazada: Number(linea.cantidad_base_rechazada),
        motivoRechazo: linea.motivo_rechazo,
      })),
    };
  }
}
