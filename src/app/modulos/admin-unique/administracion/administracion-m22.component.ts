import { CommonModule } from '@angular/common';
import { Component, DestroyRef, inject, OnDestroy, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { finalize, Observable, Subscription, timeout, TimeoutError } from 'rxjs';
import { mensajeError } from '../../../core/api/errores';
import {
  AdministracionService,
  CAMPOS_CATALOGO,
  DatosUsuarioActualizar,
  RECURSOS_CATALOGO,
  ValorCatalogo,
} from '../services/administracion.service';
import {
  BitacoraRegistro,
  ClienteDetalle,
  ConfiguracionParametro,
  ElementoCatalogo,
  RecursoCatalogo,
  UsuarioAdmin,
} from '../services/ui-admin.models';

type Pestana = 'usuarios' | 'clientes' | 'catalogos' | 'configuracion' | 'bitacora';

/** Espera local por petición; no modifica el timeout global del cliente HTTP. */
const TIEMPO_ESPERA_CARGA = 12000;
const TIEMPO_ESPERA_GUARDADO = 15000;

interface GrupoConfiguracion {
  titulo: string;
  nota: string;
  parametros: ConfiguracionParametro[];
}

/** Estado visible de una pestaña. Permite volver a ella sin repetir la petición HTTP. */
interface EstadoAdministracion {
  usuarios: UsuarioAdmin[];
  clientes: UsuarioAdmin[];
  catalogos: ElementoCatalogo[];
  configuracion: ConfiguracionParametro[];
  configuracionOriginal: ConfiguracionParametro[];
  bitacora: BitacoraRegistro[];
  clienteDetalle: ClienteDetalle | null;
  recurso: RecursoCatalogo;
  filtro: string;
  filtroActivo: boolean | null;
  filtrosBitacora: {
    accion: string;
    entidad: string;
    usuario_id: number | null;
    desde: string;
    hasta: string;
  };
  pagina: number;
  porPagina: number;
  total: number;
}

type FiltrosBitacora = EstadoAdministracion['filtrosBitacora'];

/** Claves del §11.5 del documento; la agrupación es solo presentación, no cambia valores. */
const CLAVES_PROPUESTA = new Set([
  'dias_devolucion',
  'max_intentos_entrega',
  'dias_produccion_estandar',
  'max_piezas_por_linea',
  'saldo_inicial_cuenta_simulada',
  'envio_gratis_desde',
]);
const CLAVES_SEGURIDAD = new Set([
  'intentos_login_max',
  'bloqueo_login_min',
  'vigencia_recuperacion_min',
]);
const CLAVES_ESTANCAMIENTO = new Set([
  'horas_max_recibido',
  'horas_max_confirmado',
  'dias_max_en_produccion',
  'horas_max_en_preparacion',
  'horas_max_listo_envio',
  'horas_max_en_reparto',
  'horas_alerta_devolucion',
  'dias_carrito_abandonado',
]);

@Component({
  selector: 'app-administracion-m22',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule],
  templateUrl: './administracion-m22.component.html',
  styleUrls: ['../preparacion/modulos-admin.css', './administracion-m22.css'],
})
export class AdministracionM22Component implements OnInit, OnDestroy {
  private readonly servicio = inject(AdministracionService);
  private readonly fb = inject(FormBuilder);
  private readonly ruta = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly recursos = RECURSOS_CATALOGO;
  readonly camposCatalogo = CAMPOS_CATALOGO;

  pestana: Pestana = 'usuarios';
  usuarios: UsuarioAdmin[] = [];
  clientes: UsuarioAdmin[] = [];
  catalogos: ElementoCatalogo[] = [];
  configuracion: ConfiguracionParametro[] = [];
  configuracionOriginal: ConfiguracionParametro[] = [];
  bitacora: BitacoraRegistro[] = [];
  clienteDetalle: ClienteDetalle | null = null;
  recurso: RecursoCatalogo = 'color';
  editandoUsuario: number | null = null;
  editandoCatalogo: number | null = null;
  catalogoDatos: Record<string, ValorCatalogo> = {};
  filtro = '';
  filtroActivo: boolean | null = null;
  filtrosBitacora = {
    accion: '',
    entidad: '',
    usuario_id: null as number | null,
    desde: '',
    hasta: '',
  };
  pagina = 1;
  porPagina = 20;
  total = 0;
  cargando = true;
  cargandoSeccion: Pestana = 'usuarios';
  resultadoCarga = '';
  guardandoConfiguracion = false;
  error = '';
  /** Solo se guarda tras una respuesta correcta; un error elimina la entrada y permite reintentar. */
  private readonly estados: Partial<Record<Pestana, EstadoAdministracion>> = {};
  private pestanaActual: Pestana | null = null;
  private readonly cargasEnCurso = new Set<Pestana>();
  private readonly suscripciones = new Map<Pestana, Subscription>();
  private guardandoSuscripcion: Subscription | null = null;
  aviso = '';
  passwordPendiente: UsuarioAdmin | null = null;

  usuarioForm = this.fb.group({
    nombre: ['', [Validators.required, Validators.maxLength(80)]],
    apellidos: ['', [Validators.required, Validators.maxLength(120)]],
    correo: ['', [Validators.required, Validators.email]],
    telefono: ['', [Validators.required, Validators.pattern(/^\d{10}$/)]],
    password: ['', [Validators.required, Validators.minLength(8), Validators.maxLength(128)]],
    rol: ['OPERATIVO' as 'CLIENTE' | 'OPERATIVO' | 'ADMIN', Validators.required],
    acepta_promociones: [false],
  });

  /** Usuarios y clientes sí paginan en Flask; catálogos y bitácora usan filtros estrictos. */
  get totalPaginas(): number {
    if (this.pestana === 'usuarios' || this.pestana === 'clientes') {
      return Math.max(1, Math.ceil(this.total / this.porPagina));
    }
    return 1;
  }

  get campos(): (typeof CAMPOS_CATALOGO)[RecursoCatalogo] {
    return CAMPOS_CATALOGO[this.recurso];
  }

  get hayMasCatalogos(): boolean {
    return this.pestana === 'catalogos' && this.total > this.catalogos.length;
  }

  get hayMasBitacora(): boolean {
    return this.pestana === 'bitacora' && this.total > this.bitacora.length;
  }

  get todosLosUsuariosCargados(): boolean {
    return this.usuarios.length >= this.total;
  }

  etiquetaSeccion(seccion: Pestana): string {
    const etiquetas: Record<Pestana, string> = {
      usuarios: 'Usuarios y roles',
      clientes: 'Clientes',
      catalogos: 'Catálogos',
      configuracion: 'Configuración',
      bitacora: 'Bitácora',
    };
    return etiquetas[seccion];
  }

  /** La API solo edita claves existentes: sin siembra no hay parámetros que mostrar. */
  get configuracionVacia(): boolean {
    return (
      !this.cargando &&
      !this.guardandoConfiguracion &&
      !this.error &&
      this.pestana === 'configuracion' &&
      this.configuracion.length === 0
    );
  }

  get catalogoVacio(): boolean {
    return (
      !this.cargando && !this.error && this.pestana === 'catalogos' && this.catalogos.length === 0
    );
  }

  get gruposConfiguracion(): GrupoConfiguracion[] {
    const conocidas = new Set([
      ...CLAVES_PROPUESTA,
      ...CLAVES_SEGURIDAD,
      ...CLAVES_ESTANCAMIENTO,
    ]);
    const grupos: GrupoConfiguracion[] = [
      {
        titulo: 'Negocio y calidad',
        nota: 'Parámetros definidos en el documento para precios, merma y proveedores.',
        parametros: this.configuracion.filter((p) => !conocidas.has(p.clave)),
      },
      {
        titulo: 'Estancamiento y alertas',
        nota: 'Umbrales que el centro de alertas usa para detectar pedidos detenidos.',
        parametros: this.configuracion.filter((p) => CLAVES_ESTANCAMIENTO.has(p.clave)),
      },
      {
        titulo: 'Seguridad',
        nota: 'Bloqueo por intentos fallidos y vigencia de recuperación.',
        parametros: this.configuracion.filter((p) => CLAVES_SEGURIDAD.has(p.clave)),
      },
      {
        titulo: 'Propuestas pendientes de confirmación',
        nota: 'El documento las marca como propuesta: no están definidas y deben confirmarse antes de usarlas como regla.',
        parametros: this.configuracion.filter((p) => CLAVES_PROPUESTA.has(p.clave)),
      },
    ];
    return grupos.filter((grupo) => grupo.parametros.length > 0);
  }

  ngOnInit(): void {
    const secciones: Record<string, Pestana> = {
      usuarios: 'usuarios',
      clientes: 'clientes',
      catalogos: 'catalogos',
      configuracion: 'configuracion',
      bitacora: 'bitacora',
    };
    this.ruta.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.activarPestana(secciones[params.get('seccion') ?? ''] ?? 'usuarios');
    });
  }

  ngOnDestroy(): void {
    this.guardandoSuscripcion?.unsubscribe();
    this.guardandoSuscripcion = null;
    for (const seccion of [...this.suscripciones.keys()]) this.cancelarCarga(seccion);
  }

  cambiar(pestana: Pestana): void {
    if (pestana === this.pestana) return;
    this.activarPestana(pestana);
    void this.router.navigate(['/panel-admin/sistema', pestana]);
  }

  /** Cambia de sección reutilizando el estado ya cargado; solo pide datos si no hay caché válida. */
  private activarPestana(destino: Pestana): void {
    if (this.pestanaActual === destino) return;
    if (this.pestanaActual) {
      this.cancelarCarga(this.pestanaActual);
      if (this.error) delete this.estados[this.pestanaActual];
      // El estado ya se guardó al recibir una respuesta válida; no se cachean cargas canceladas.
    }

    const cached = this.estados[destino];
    this.pestana = destino;
    this.pestanaActual = destino;
    this.error = '';
    this.aviso = '';
    this.passwordPendiente = null;
    this.resultadoCarga = '';
    this.cargando = this.cargasEnCurso.has(destino);
    this.cargandoSeccion = destino;

    if (cached) {
      this.restaurar(cached);
      this.cargando = this.cargasEnCurso.has(destino);
      return;
    }

    if (this.cargando) return;

    this.pagina = 1;
    this.filtro = '';
    this.filtroActivo = null;
    this.filtrosBitacora = this.filtrosVacios();
    this.clienteDetalle = null;
    this.cargar();
  }

  private filtrosVacios(): FiltrosBitacora {
    return { accion: '', entidad: '', usuario_id: null, desde: '', hasta: '' };
  }

  private guardar(pestana: Pestana): void {
    const base: EstadoAdministracion = {
      usuarios: [],
      clientes: [],
      catalogos: [],
      configuracion: [],
      configuracionOriginal: [],
      bitacora: [],
      clienteDetalle: null,
      recurso: 'color',
      filtro: '',
      filtroActivo: null,
      filtrosBitacora: this.filtrosVacios(),
      pagina: this.pagina,
      porPagina: this.porPagina,
      total: this.total,
    };

    if (pestana === 'usuarios') {
      base.usuarios = [...this.usuarios];
      base.filtro = this.filtro;
    } else if (pestana === 'clientes') {
      base.clientes = [...this.clientes];
      base.filtro = this.filtro;
      base.clienteDetalle = this.clienteDetalle;
    } else if (pestana === 'catalogos') {
      base.catalogos = [...this.catalogos];
      base.recurso = this.recurso;
      base.filtro = this.filtro;
      base.filtroActivo = this.filtroActivo;
    } else if (pestana === 'configuracion') {
      base.configuracion = this.configuracion.map((p) => ({ ...p }));
      base.configuracionOriginal = this.configuracionOriginal.map((p) => ({ ...p }));
    } else {
      base.bitacora = [...this.bitacora];
      base.filtrosBitacora = { ...this.filtrosBitacora };
    }
    this.estados[pestana] = base;
  }

  private restaurar(estado: EstadoAdministracion): void {
    this.usuarios = [...estado.usuarios];
    this.clientes = [...estado.clientes];
    this.catalogos = [...estado.catalogos];
    this.configuracion = estado.configuracion.map((p) => ({ ...p }));
    this.configuracionOriginal = estado.configuracionOriginal.map((p) => ({ ...p }));
    this.bitacora = [...estado.bitacora];
    this.clienteDetalle = estado.clienteDetalle;
    this.recurso = estado.recurso;
    this.filtro = estado.filtro;
    this.filtroActivo = estado.filtroActivo;
    this.filtrosBitacora = { ...estado.filtrosBitacora };
    this.pagina = estado.pagina;
    this.porPagina = estado.porPagina;
    this.total = estado.total;
  }

  cargar(): void {
    // Mientras el PATCH está en curso, un GET sobrescribiría los valores que se están guardando.
    if (this.pestana === 'configuracion' && this.guardandoConfiguracion) return;
    this.cargando = true;
    this.error = '';
    if (this.pestana === 'usuarios') return this.cargarUsuarios();
    if (this.pestana === 'clientes') return this.cargarClientes();
    if (this.pestana === 'catalogos') return this.cargarCatalogo();
    if (this.pestana === 'configuracion') return this.cargarConfiguracion();
    this.cargarBitacora();
  }

  private aplicarPagina(total: number, pagina: number, porPagina: number): void {
    this.total = total;
    this.pagina = pagina;
    this.porPagina = porPagina;
  }

  private cancelarCarga(seccion: Pestana): void {
    this.suscripciones.get(seccion)?.unsubscribe();
    this.suscripciones.delete(seccion);
    this.cargasEnCurso.delete(seccion);
  }

  /** Una sola petición activa por pestaña: cancela la anterior, aplica timeout y limpia el estado. */
  private suscribirCarga<T>(
    seccion: Pestana,
    fuente: Observable<T>,
    mensajePredeterminado: string,
    aplicar: (valor: T) => number,
  ): void {
    this.cancelarCarga(seccion);
    const suscripcion = new Subscription();
    this.suscripciones.set(seccion, suscripcion);
    this.cargasEnCurso.add(seccion);
    this.cargandoSeccion = seccion;
    if (seccion === this.pestana) {
      this.cargando = true;
      this.error = '';
      this.resultadoCarga = '';
    }

    let estado: 'listo' | 'error' = 'error';
    let registros = 0;
    suscripcion.add(
      fuente
        .pipe(
          timeout(TIEMPO_ESPERA_CARGA),
          finalize(() => {
            if (this.suscripciones.get(seccion) !== suscripcion) return;
            this.suscripciones.delete(seccion);
            this.cargasEnCurso.delete(seccion);
            if (seccion === this.pestana) {
              this.cargando = this.cargasEnCurso.has(seccion);
              this.resultadoCarga =
                estado === 'listo'
                  ? `${this.etiquetaSeccion(seccion)}: ${registros} registros disponibles.`
                  : '';
            }
          }),
        )
        .subscribe({
          next: (valor) => {
            if (this.pestanaActual !== seccion) return;
            registros = aplicar(valor);
            estado = 'listo';
            // Un resultado vacío no se considera caché válida: al volver se consulta de nuevo.
            if (registros > 0) this.guardar(seccion);
            else delete this.estados[seccion];
          },
          error: (error: unknown) => {
            if (this.pestanaActual !== seccion) return;
            this.error = this.mensajePeticion(error, mensajePredeterminado);
            delete this.estados[seccion];
          },
        }),
    );
  }

  private mensajePeticion(error: unknown, predeterminado: string): string {
    if (error instanceof TimeoutError) {
      return 'La solicitud tardó demasiado. Revisa la conexión con la API y vuelve a intentar.';
    }
    return mensajeError(error, predeterminado);
  }

  private cargarUsuarios(): void {
    this.suscribirCarga(
      'usuarios',
      this.servicio.listarUsuarios({ pagina: this.pagina, por_pagina: this.porPagina }),
      'No se pudo cargar la lista de usuarios.',
      (respuesta) => {
        this.usuarios = respuesta.items;
        this.aplicarPagina(respuesta.total, respuesta.pagina, respuesta.por_pagina);
        return respuesta.total;
      },
    );
  }

  private cargarClientes(): void {
    this.suscribirCarga(
      'clientes',
      this.servicio.listarClientes({ pagina: this.pagina, por_pagina: this.porPagina }),
      'No se pudo cargar el directorio de clientes.',
      (respuesta) => {
        this.clientes = respuesta.items;
        this.aplicarPagina(respuesta.total, respuesta.pagina, respuesta.por_pagina);
        return respuesta.total;
      },
    );
  }

  private cargarCatalogo(): void {
    this.suscribirCarga(
      'catalogos',
      this.servicio.listarCatalogo(this.recurso, {
        q: this.filtro || undefined,
        activa: this.filtroActivo ?? undefined,
      }),
      'No se pudo cargar el catálogo.',
      (respuesta) => {
        this.catalogos = respuesta.items;
        this.aplicarPagina(respuesta.total, respuesta.pagina, respuesta.por_pagina);
        return respuesta.total;
      },
    );
  }

  private cargarConfiguracion(): void {
    this.suscribirCarga(
      'configuracion',
      this.servicio.listarConfiguracion(),
      'No se pudo cargar la configuración.',
      (parametros) => {
        this.configuracion = parametros;
        this.configuracionOriginal = parametros.map((p) => ({ ...p }));
        this.total = parametros.length;
        return parametros.length;
      },
    );
  }

  cargarBitacora(): void {
    this.suscribirCarga(
      'bitacora',
      this.servicio.listarBitacora({
        accion: this.filtrosBitacora.accion || undefined,
        entidad: this.filtrosBitacora.entidad || undefined,
        usuario_id: this.filtrosBitacora.usuario_id ?? undefined,
        desde: this.filtrosBitacora.desde || undefined,
        hasta: this.filtrosBitacora.hasta || undefined,
      }),
      'No se pudo cargar la bitácora.',
      (respuesta) => {
        this.bitacora = respuesta.items;
        this.aplicarPagina(respuesta.total, respuesta.pagina, respuesta.por_pagina);
        return respuesta.total;
      },
    );
  }

  cambiarPagina(delta: number): void {
    const destino = this.pagina + delta;
    if (destino < 1 || destino > this.totalPaginas) return;
    this.pagina = destino;
    this.cargar();
  }

  limpiarFiltrosBitacora(): void {
    this.filtrosBitacora = { accion: '', entidad: '', usuario_id: null, desde: '', hasta: '' };
    this.pagina = 1;
    this.cargarBitacora();
  }

  reintentar(): void {
    delete this.estados[this.pestana];
    this.cargar();
  }

  get listaUsuarios(): UsuarioAdmin[] {
    return this.filtrar(this.usuarios);
  }

  get listaClientes(): UsuarioAdmin[] {
    return this.filtrar(this.clientes);
  }

  private filtrar<T extends object>(lista: T[]): T[] {
    const texto = this.filtro.trim().toLowerCase();
    if (!texto) return lista;
    return lista.filter((item) => Object.values(item).join(' ').toLowerCase().includes(texto));
  }

  guardarUsuario(): void {
    if (this.usuarioForm.invalid) {
      this.usuarioForm.markAllAsTouched();
      return;
    }
    const valores = this.usuarioForm.getRawValue();
    this.error = '';
    if (!valores.rol) {
      this.error = 'Selecciona el rol de la cuenta.';
      return;
    }
    if (this.editandoUsuario) {
      const cambios: DatosUsuarioActualizar = {
        nombre: valores.nombre ?? undefined,
        apellidos: valores.apellidos ?? undefined,
        telefono: valores.telefono ?? undefined,
        rol: valores.rol ?? undefined,
        acepta_promociones: valores.acepta_promociones ?? undefined,
      };
      this.servicio
        .actualizarUsuario(this.editandoUsuario, cambios)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.aviso = 'Usuario actualizado.';
            this.limpiarUsuario();
            this.cargarUsuarios();
          },
          error: (error: unknown) => {
            this.error = mensajeError(error, 'No se pudo actualizar el usuario.');
          },
        });
      return;
    }
    this.servicio
      .crearUsuario({
        nombre: valores.nombre ?? '',
        apellidos: valores.apellidos ?? '',
        correo: valores.correo ?? '',
        telefono: valores.telefono ?? '',
        password: valores.password ?? '',
        rol: valores.rol,
        acepta_promociones: valores.acepta_promociones ?? false,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.aviso = 'Usuario creado.';
          this.limpiarUsuario();
          this.cargarUsuarios();
        },
        error: (error: unknown) => {
          this.error = mensajeError(error, 'No se pudo crear el usuario.');
        },
      });
  }

  editarUsuario(usuario: UsuarioAdmin): void {
    this.editandoUsuario = usuario.id;
    this.usuarioForm.patchValue({
      nombre: usuario.nombre,
      apellidos: usuario.apellidos,
      correo: usuario.correo,
      telefono: usuario.telefono,
      rol: usuario.rol,
      acepta_promociones: usuario.acepta_promociones,
      password: '',
    });
    this.usuarioForm.controls.password.clearValidators();
    this.usuarioForm.controls.password.updateValueAndValidity();
    this.usuarioForm.controls.correo.disable();
  }

  limpiarUsuario(): void {
    this.editandoUsuario = null;
    this.usuarioForm.reset({ rol: 'OPERATIVO', acepta_promociones: false });
    this.usuarioForm.controls.password.setValidators([
      Validators.required,
      Validators.minLength(8),
      Validators.maxLength(128),
    ]);
    this.usuarioForm.controls.password.updateValueAndValidity();
    this.usuarioForm.controls.correo.enable();
  }

  esUltimoAdminVisible(usuario: UsuarioAdmin): boolean {
    if (usuario.rol !== 'ADMIN' || usuario.estado_cuenta !== 'ACTIVA') return false;
    if (!this.todosLosUsuariosCargados) return false;
    return (
      this.usuarios.filter((u) => u.rol === 'ADMIN' && u.estado_cuenta === 'ACTIVA').length <= 1
    );
  }

  alternarEstado(usuario: UsuarioAdmin): void {
    if (this.esUltimoAdminVisible(usuario)) {
      this.error = 'No se puede desactivar al último Administrador. Flask también lo rechaza.';
      return;
    }
    const accion = usuario.estado_cuenta === 'ACTIVA' ? 'desactivar' : 'reactivar';
    if (!confirm(`¿${accion} la cuenta de ${usuario.nombre}?`)) return;
    this.error = '';
    const peticion: Observable<unknown> =
      usuario.estado_cuenta === 'ACTIVA'
        ? this.servicio.desactivarUsuario(usuario.id)
        : this.servicio.actualizarUsuario(usuario.id, { estado_cuenta: 'ACTIVA' });
    peticion.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.aviso = `Cuenta ${usuario.estado_cuenta === 'ACTIVA' ? 'desactivada' : 'reactivada'} correctamente.`;
        this.cargarUsuarios();
      },
      error: (error: unknown) => {
        this.error = mensajeError(error, 'No se pudo cambiar el estado de la cuenta.');
      },
    });
  }

  /** No existe endpoint de restablecimiento en el contrato verificado: solo se explica al usuario. */
  restablecerContrasena(usuario: UsuarioAdmin): void {
    this.passwordPendiente = usuario;
    this.error = '';
  }

  cerrarRestablecimiento(): void {
    this.passwordPendiente = null;
  }

  verCliente(id: number): void {
    this.error = '';
    this.clienteDetalle = null;
    this.servicio
      .obtenerCliente(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detalle) => {
          if (this.pestanaActual !== 'clientes') return;
          this.clienteDetalle = detalle;
          this.guardar('clientes');
        },
        error: (error: unknown) => {
          if (this.pestanaActual !== 'clientes') return;
          this.error = mensajeError(error, 'No se pudo consultar el detalle del cliente.');
        },
      });
  }

  cambiarRecurso(recurso: RecursoCatalogo): void {
    this.recurso = recurso;
    this.pagina = 1;
    this.editandoCatalogo = null;
    this.catalogoDatos = {};
    this.filtro = '';
    this.filtroActivo = null;
    this.cargarCatalogo();
  }

  nuevoCatalogo(): void {
    this.editandoCatalogo = null;
    this.catalogoDatos = this.valoresIniciales();
  }

  private valoresIniciales(): Record<string, ValorCatalogo> {
    const valores: Record<string, ValorCatalogo> = {};
    for (const campo of this.campos) {
      valores[campo.nombre] = campo.tipo === 'booleano' ? true : '';
    }
    return valores;
  }

  editarCatalogo(elemento: ElementoCatalogo): void {
    this.editandoCatalogo = elemento.id;
    this.catalogoDatos = {};
    for (const campo of this.campos) {
      this.catalogoDatos[campo.nombre] = elemento[campo.nombre] ?? null;
    }
  }

  guardarCatalogo(): void {
    const datos: Record<string, ValorCatalogo> = {};
    for (const campo of this.campos) {
      if (this.editandoCatalogo && campo.soloCreacion) continue;
      const valor = this.catalogoDatos[campo.nombre];
      if (valor === '' && campo.tipo === 'numero') continue;
      datos[campo.nombre] =
        campo.tipo === 'numero' && valor !== null && valor !== '' ? Number(valor) : valor;
      if (
        (campo.nombre === 'codigo' || campo.nombre === 'prefijo_sku') &&
        typeof datos[campo.nombre] === 'string'
      ) {
        datos[campo.nombre] = String(datos[campo.nombre]).trim().toUpperCase();
      }
    }
    const requerido: Partial<Record<RecursoCatalogo, string>> = {
      color: 'codigo',
      talla: 'codigo',
      'categoria-producto': 'prefijo_sku',
    };
    const campoRequerido = requerido[this.recurso];
    if (!datos['nombre'] || (campoRequerido && !this.editandoCatalogo && !datos[campoRequerido])) {
      this.error = 'Completa los campos obligatorios del catálogo.';
      return;
    }
    if (this.recurso === 'color' && !/^#[0-9A-Fa-f]{6}$/.test(String(datos['hex'] ?? ''))) {
      this.error = 'El color debe tener el formato #RRGGBB.';
      return;
    }
    if (this.recurso === 'causa-merma' && !['MATERIAL', 'PRODUCTO', 'AMBOS'].includes(String(datos['aplica_a'] ?? ''))) {
      this.error = 'Selecciona una aplicación válida para la causa de merma.';
      return;
    }
    if (this.recurso === 'tarifa-envio') {
      const inicio = String(datos['cp_inicio'] ?? '');
      const fin = String(datos['cp_fin'] ?? '');
      const costo = Number(datos['costo']);
      const dias = Number(datos['dias_estimados']);
      if (!/^\d{5}$/.test(inicio) || !/^\d{5}$/.test(fin) || inicio > fin) {
        this.error = 'Los códigos postales deben tener 5 dígitos y el inicial no puede ser mayor al final.';
        return;
      }
      if (!Number.isFinite(costo) || costo < 0 || !Number.isInteger(dias) || dias < 0) {
        this.error = 'Indica un costo válido y días estimados enteros.';
        return;
      }
      datos['costo'] = costo.toFixed(2);
    }
    this.error = '';
    const peticion = this.editandoCatalogo
      ? this.servicio.actualizarCatalogo(this.recurso, this.editandoCatalogo, datos)
      : this.servicio.crearCatalogo(this.recurso, datos);
    peticion.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.aviso = 'Elemento de catálogo guardado.';
        this.nuevoCatalogo();
        this.cargarCatalogo();
      },
      error: (error: unknown) => {
        this.error = mensajeError(error, 'No se pudo guardar el elemento de catálogo.');
      },
    });
  }

  eliminarCatalogo(elemento: ElementoCatalogo): void {
    const nombre = String(elemento['nombre'] ?? ' este elemento');
    if (!confirm(`¿Desactivar o eliminar "${nombre}"? Flask validará si ya se usó; un código que generó SKU solo puede desactivarse.`)) return;
    this.error = '';
    this.servicio
      .eliminarCatalogo(this.recurso, elemento.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.aviso = 'Elemento desactivado o eliminado según sus relaciones.';
          this.cargarCatalogo();
        },
        error: (error: unknown) => {
          this.error = mensajeError(error, 'No se pudo desactivar el elemento.');
        },
      });
  }

  guardarConfiguracion(): void {
    if (this.guardandoConfiguracion) return;
    const cambios: Record<string, string | number> = {};
    for (const parametro of this.configuracion) {
      const original = this.configuracionOriginal.find((p) => p.clave === parametro.clave);
      if (original && original.valor !== parametro.valor) cambios[parametro.clave] = parametro.valor;
    }
    if (!Object.keys(cambios).length) {
      this.aviso = 'No hay parámetros modificados.';
      return;
    }
    this.error = '';
    this.aviso = '';
    this.guardandoConfiguracion = true;
    const suscripcion = new Subscription();
    this.guardandoSuscripcion = suscripcion;
    suscripcion.add(
      this.servicio
        .actualizarConfiguracion(cambios)
        .pipe(
          timeout(TIEMPO_ESPERA_GUARDADO),
          finalize(() => {
            if (this.guardandoSuscripcion === suscripcion) this.guardandoSuscripcion = null;
            this.guardandoConfiguracion = false;
          }),
        )
        .subscribe({
          next: () => {
            this.configuracionOriginal = this.configuracion.map((p) => ({ ...p }));
            this.aviso = 'Configuración actualizada y auditada.';
            this.cargarConfiguracion();
          },
          error: (error: unknown) => {
            this.error = this.mensajePeticion(error, 'No se pudo actualizar la configuración.');
            delete this.estados['configuracion'];
          },
        }),
    );
  }

  valorElemento(elemento: ElementoCatalogo, campo: string): string {
    const valor = elemento[campo];
    return valor === null || valor === undefined ? '—' : String(valor);
  }
}
