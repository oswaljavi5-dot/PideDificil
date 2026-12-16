# PideDificil 🍔

App de domicilios para El Difícil, Magdalena. Los clientes piden y pagan con el QR del negocio (Nequi, Bancolombia, Bre-B…) y suben la captura del comprobante; el negocio verifica el pago y despacha.

## Cómo está hecha

- `index.html`: la página (clientes, panel del negocio y panel admin).
- `server.js`: servidor Node + Express con base de datos Postgres. Las fotos, QR y comprobantes se guardan dentro de la base de datos (el disco del plan gratis de Render se borra en cada despliegue).
- Los comprobantes de pago son privados: solo los ve el negocio con su sesión.

## Variables de entorno

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Conexión a Postgres |
| `ADMIN_PASS` | Clave del administrador (obligatoria para entrar al panel admin) |
| `ADMIN_USER` | Usuario del administrador (por defecto `admin`) |

## Correr en tu computador

```bash
npm install
DATABASE_URL=postgresql://usuario:clave@localhost:5432/pide ADMIN_PASS=una-clave-larga npm start
```

Abre http://localhost:3000
