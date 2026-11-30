import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ActivatedRoute,
  NavigationEnd,
  Router,
  RouterLink,
  RouterLinkActive,
  RouterOutlet,
} from '@angular/router';
import { filter } from 'rxjs';
import { AvisoToast } from '../../../compartido/componentes/aviso-toast/aviso-toast';
import { PerfilSesionServicio } from '../../../nucleo/servicios/perfil-sesion-servicio';
import { AuthSessionService, type RolUsuario } from '../services/auth-session.service';

interface EnlacePanel {
  etiqueta: string;
  ruta: string;
  icono: string;
  roles: RolUsuario[];
  exacto?: boolean;
  hijos?: EnlacePanel[];
}

interface GrupoPanel {
  titulo: string;
  enlaces: EnlacePanel[];
}

const ADMIN: RolUsuario[] = ['ADMIN'];
const OPERATIVO_Y_ADMIN: RolUsuario[] = ['ADMIN', 'OPERATIVO'];
const TODOS: RolUsuario[] = ['CLIENTE', 'ADMIN', 'OPERATIVO'];

/**
 * Shell único del panel administrativo. Sustituye al antiguo layout de
 * `Administracion` y conserva el diseño Vintage Collegiate del panel nuevo.
 * La visibilidad de enlaces es orientativa: la autoridad la aplica Flask.
 */
@Component({
  selector: 'app-panel-admin',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    AvisoToast,
  ],
  templateUrl: './panel-admin.component.html',
  styleUrl: './panel-admin.component.css',
})
export class PanelAdminComponent {
  private readonly auth = inject(AuthSessionService);
  private readonly perfilSesion = inject(PerfilSesionServicio);
  private readonly router = inject(Router);
  private readonly ruta = inject(ActivatedRoute);

  protected readonly titulo = signal('Panel administrativo');
  protected readonly menuAbierto = signal(false);
  protected readonly submenuAbierto = signal<string | null>(null);

  /** Visibilidad derivada del rol real devuelto por Flask; no hay selector de perfil. */
  protected readonly rol = computed<RolUsuario | null>(() => this.perfilSesion.rol());

  private readonly grupos: GrupoPanel[] = [
    {
      titulo: 'General',
      enlaces: [
        { etiqueta: 'Inicio', ruta: '/panel', icono: '⌂', roles: OPERATIVO_Y_ADMIN, exacto: true },
        { etiqueta: 'Ver tienda', ruta: '/catalogo', icono: '◇', roles: TODOS },
      ],
    },
    {
      titulo: 'Catálogos',
      enlaces: [
        {
          etiqueta: 'Productos',
          ruta: '/admin/productos',
          icono: '▤',
          roles: ADMIN,
          hijos: [
            { etiqueta: 'Catálogo maestro', ruta: '/admin/productos', icono: '·', roles: ADMIN, exacto: true },
            { etiqueta: 'Prendas nuevas', ruta: '/admin/productos/nuevas', icono: '·', roles: ADMIN },
            { etiqueta: 'Categorías', ruta: '/admin/productos/categorias', icono: '·', roles: ADMIN },
            { etiqueta: 'Imágenes', ruta: '/admin/productos/imagenes', icono: '·', roles: ADMIN },
            { etiqueta: 'Nuevo producto', ruta: '/admin/productos/nuevo', icono: '·', roles: ADMIN },
            { etiqueta: 'Variantes', ruta: '/admin/productos/variantes', icono: '·', roles: ADMIN },
          ],
        },
        { etiqueta: 'Recetas y costos', ruta: '/admin/recetas', icono: '◍', roles: ADMIN },
      ],
    },
    {
      titulo: 'Operación',
      enlaces: [
        { etiqueta: 'Pedidos', ruta: '/admin/pedidos', icono: '▥', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Inventario PT', ruta: '/operacion/inventario-pt', icono: '▣', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Inventario MP', ruta: '/inventario-mp', icono: '▢', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Producción', ruta: '/produccion', icono: '⚙', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Mermas', ruta: '/mermas', icono: '⊙', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Preparación', ruta: '/panel-admin/preparacion', icono: '▦', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Entregas', ruta: '/panel-admin/entregas', icono: '➜', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Devoluciones', ruta: '/operacion/devoluciones', icono: '↶', roles: OPERATIVO_Y_ADMIN },
      ],
    },
    {
      titulo: 'Gerencia',
      enlaces: [
        { etiqueta: 'Ventas', ruta: '/ventas', icono: '＄', roles: ADMIN },
        {
          etiqueta: 'Compras',
          ruta: '/compras',
          icono: '＄',
          roles: OPERATIVO_Y_ADMIN,
          hijos: [
            { etiqueta: 'Requisiciones', ruta: '/compras', icono: '·', roles: ADMIN, exacto: true },
            { etiqueta: 'Órdenes de compra', ruta: '/compras/ordenes', icono: '·', roles: ADMIN },
            { etiqueta: 'Recepciones', ruta: '/recepciones', icono: '·', roles: OPERATIVO_Y_ADMIN },
          ],
        },
        { etiqueta: 'Proveedores', ruta: '/proveedores', icono: '◊', roles: ADMIN },
        { etiqueta: 'Dashboard gerencial', ruta: '/panel-admin/dashboard', icono: '▦', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Centro de alertas', ruta: '/panel-admin/alertas', icono: '◉', roles: OPERATIVO_Y_ADMIN },
        { etiqueta: 'Administración', ruta: '/panel-admin/sistema', icono: '⚙', roles: ADMIN },
      ],
    },
  ];

  protected readonly gruposVisibles = computed(() =>
    this.grupos
      .map((grupo) => {
        const rol = this.rol();
        return {
          titulo: grupo.titulo,
          enlaces: rol
            ? grupo.enlaces
                .filter((enlace) => enlace.roles.includes(rol))
                .map((enlace) => ({
                  ...enlace,
                  hijos: enlace.hijos?.filter((hijo) => hijo.roles.includes(rol)),
                }))
            : [],
        };
      })
      .filter((grupo) => grupo.enlaces.length > 0),
  );

  protected readonly rolEtiqueta = computed(() => this.perfilSesion.perfil() ?? 'Sin sesión');
  protected readonly nombreUsuario = computed(() => this.auth.usuario?.nombre || 'Usuario');
  protected readonly inicialUsuario = computed(() => this.nombreUsuario().charAt(0).toUpperCase());

  constructor() {
    this.actualizarTitulo();
    this.router.events
      .pipe(filter((evento) => evento instanceof NavigationEnd), takeUntilDestroyed())
      .subscribe((evento) => {
        this.actualizarTitulo();
        this.sincronizarSubmenus((evento as NavigationEnd).urlAfterRedirects);
      });
  }

  protected cerrarMenu(): void {
    this.menuAbierto.set(false);
  }

  protected alternarMenu(): void {
    this.menuAbierto.update((abierto) => !abierto);
  }

  protected alternarSubmenu(clave: string): void {
    this.submenuAbierto.update((abierto) => (abierto === clave ? null : clave));
  }

  private sincronizarSubmenus(url: string): void {
    const ruta = url.split('?')[0];
    const hijos = this.grupos.flatMap((grupo) => grupo.enlaces).filter((enlace) => enlace.hijos);
    const activo = hijos.find(
      (enlace) =>
        ruta === enlace.ruta ||
        ruta.startsWith(`${enlace.ruta}/`) ||
        enlace.hijos?.some((hijo) => ruta === hijo.ruta || ruta.startsWith(`${hijo.ruta}/`)),
    );
    this.submenuAbierto.set(activo?.ruta ?? null);
  }

  salir(): void {
    this.auth.cerrarSesion().subscribe({
      next: () => this.router.navigateByUrl('/login-admin'),
      error: () => this.router.navigateByUrl('/login-admin'),
    });
  }

  private actualizarTitulo(): void {
    // `firstChild` es un ActivatedRoute y su `snapshot` puede no existir todavía
    // mientras el RouterOutlet crea el componente; usar el snapshot evita el error.
    const datos = this.ruta.snapshot.firstChild?.data ?? this.ruta.snapshot.data;
    this.titulo.set(String(datos['titulo'] ?? 'Panel administrativo'));
  }
}
