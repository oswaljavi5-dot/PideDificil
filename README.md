# PideDificil 🍔

App de domicilios para El Difícil, Magdalena. Los clientes piden y eligen cómo pagar: **efectivo** al recibir (pueden indicar con cuánto pagan para el vuelto) o **transferencia** con el QR del negocio (Nequi, Bancolombia, Bre-B…), subiendo la captura del comprobante. El panel del negocio avisa cada pedido nuevo con sonido, vibración y notificación.

## Cómo está hecha

- `index.html`: la página (clientes, panel del negocio y panel admin).
- `sw.js`: muestra las notificaciones de pedidos nuevos en el celular del negocio.
- `server.js`: servidor Node + Express con base de datos Postgres. Las fotos, QR y comprobantes se guardan dentro de la base de datos (el disco del plan gratis de Render se borra en cada despliegue).
- Los comprobantes de pago son privados: solo los ve el negocio con su sesión.

## Variables de entorno

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Conexión a Postgres |
| `ADMIN_PASS` | Clave del administrador (obligatoria para entrar al panel admin) |
| `ADMIN_USER` | Usuario del administrador (por defecto `admin`) |
| `ZONA_RADIO_KM` | Radio en km alrededor de El Difícil donde se aceptan pedidos (por defecto `5`) |
| `ZONA_LAT`, `ZONA_LNG`, `ZONA_NOMBRE` | Centro y nombre de la zona (por defecto el centro de El Difícil) |

## Correr en tu computador

```bash
npm install
DATABASE_URL=postgresql://usuario:clave@localhost:5432/pide ADMIN_PASS=una-clave-larga npm start
```

Abre http://localhost:3000
