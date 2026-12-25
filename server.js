// PideYa - servidor (Express + Postgres)
// Las fotos se guardan dentro de la base de datos, porque el disco de Render (plan gratis) se borra en cada despliegue.
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').toLowerCase();
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const DIAS_SESION = 30;
// Primer pueblo (El Difícil). Solo se usa para crear el pueblo inicial; después los pueblos viven en la base de datos.
const ZONA = {
  nombre: process.env.ZONA_NOMBRE || 'El Difícil',
  lat: parseFloat(process.env.ZONA_LAT) || 9.8483,
  lng: parseFloat(process.env.ZONA_LNG) || -74.2358,
  radioKm: parseFloat(process.env.ZONA_RADIO_KM) || 5
};
function distanciaKm(lat1, lng1, lat2, lng2) {
  const r = x => x * Math.PI / 180, R = 6371;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// Domicilio por distancia: valor base + valor por km. La distancia en línea recta se multiplica por 1,3
// para acercarla a lo que se recorre por las calles. Se redondea hacia arriba a múltiplos de $500.
// (La página usa exactamente la misma fórmula para mostrar el precio antes de pedir.)
const FACTOR_CALLES = 1.3;
function calcularDomicilio(n, lat, lng) {
  if (!n.por_km || n.lat == null || n.lng == null || lat == null || lng == null) return { valor: n.domicilio, km: null };
  const km = Math.round(distanciaKm(n.lat, n.lng, lat, lng) * FACTOR_CALLES * 10) / 10;
  return { valor: Math.ceil((n.domicilio + n.por_km * km) / 500) * 500, km };
}

if (!process.env.DATABASE_URL) { console.error('Falta la variable DATABASE_URL'); process.exit(1); }
const local = /localhost|127\.0\.0\.1|\/tmp|^postgres(ql)?:\/\/[^@]*@[^.]*\//.test(process.env.DATABASE_URL);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } });
const q = (text, params) => pool.query(text, params);

// ---------- base de datos ----------
async function iniciarDB() {
  await q(`
    CREATE TABLE IF NOT EXISTS imagenes (
      id SERIAL PRIMARY KEY, mime TEXT NOT NULL, datos BYTEA NOT NULL,
      privada BOOLEAN NOT NULL DEFAULT false, creado TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS negocios (
      id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, usuario TEXT NOT NULL UNIQUE, clave_hash TEXT NOT NULL,
      whatsapp TEXT NOT NULL, categoria TEXT NOT NULL, img_id INT, qr_id INT,
      domicilio INT NOT NULL DEFAULT 0,
      horario JSONB NOT NULL DEFAULT '{"siempre":false,"abre":"10:00","cierra":"22:00","dias":[0,1,2,3,4,5,6],"pausado":false}',
      creado TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS productos (
      id SERIAL PRIMARY KEY, negocio_id INT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
      nombre TEXT NOT NULL, precio INT NOT NULL, descripcion TEXT NOT NULL DEFAULT '', seccion TEXT NOT NULL DEFAULT '',
      img_id INT, agotado BOOLEAN NOT NULL DEFAULT false, creado TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS pedidos (
      id SERIAL PRIMARY KEY, codigo TEXT NOT NULL UNIQUE, negocio_id INT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
      cliente_nombre TEXT NOT NULL, cliente_tel TEXT NOT NULL, cliente_dir TEXT NOT NULL, notas TEXT NOT NULL DEFAULT '',
      items JSONB NOT NULL, domicilio INT NOT NULL, total INT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'por_verificar', motivo TEXT, comprobante_id INT,
      creado TIMESTAMPTZ NOT NULL DEFAULT now(), actualizado TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS pedidos_negocio ON pedidos(negocio_id, creado DESC);
    CREATE TABLE IF NOT EXISTS sesiones (
      token TEXT PRIMARY KEY, tipo TEXT NOT NULL, negocio_id INT REFERENCES negocios(id) ON DELETE CASCADE,
      creado TIMESTAMPTZ NOT NULL DEFAULT now());
  `);
  await q(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS metodo_pago TEXT NOT NULL DEFAULT 'transferencia';
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS paga_con INT;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cliente_lat DOUBLE PRECISION;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cliente_lng DOUBLE PRECISION;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS distancia_km REAL;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS por_km INT NOT NULL DEFAULT 0;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
           CREATE TABLE IF NOT EXISTS ajustes_app (clave TEXT PRIMARY KEY, valor TEXT NOT NULL);
           CREATE TABLE IF NOT EXISTS push_subs (
             id SERIAL PRIMARY KEY, negocio_id INT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
             endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, creado TIMESTAMPTZ NOT NULL DEFAULT now());
           CREATE TABLE IF NOT EXISTS push_clientes (
             id SERIAL PRIMARY KEY, pedido_id INT NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
             endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, creado TIMESTAMPTZ NOT NULL DEFAULT now(),
             UNIQUE (pedido_id, endpoint));
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS eta_min INT;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS en_camino_at TIMESTAMPTZ;`);
  await q(`ALTER TABLE negocios ADD COLUMN IF NOT EXISTS enlace TEXT UNIQUE;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS terminos_at TIMESTAMPTZ;
           CREATE TABLE IF NOT EXISTS categorias (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL UNIQUE, orden INT NOT NULL DEFAULT 0);`);
  await q(`CREATE TABLE IF NOT EXISTS categorias_producto (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL UNIQUE, orden INT NOT NULL DEFAULT 0)`);
  await q(`ALTER TABLE productos ADD COLUMN IF NOT EXISTS adicionales JSONB NOT NULL DEFAULT '[]';
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS recoger BOOLEAN NOT NULL DEFAULT false;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS recoger_efectivo BOOLEAN NOT NULL DEFAULT true;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS direccion TEXT NOT NULL DEFAULT '';
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'domicilio';
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS mesas_activo BOOLEAN NOT NULL DEFAULT false;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS mesas_cantidad INT NOT NULL DEFAULT 0;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS mesa INT;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cuenta_cerrada BOOLEAN NOT NULL DEFAULT false;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cerrado_at TIMESTAMPTZ;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS regalo JSONB;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS clave_cliente TEXT;
           ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cancelado_cliente BOOLEAN NOT NULL DEFAULT false;`);
  // Visitas anónimas: un número al azar del navegador, sin IP ni datos personales
  await q(`CREATE TABLE IF NOT EXISTS visitas (dia DATE NOT NULL, visitante TEXT NOT NULL, pueblo_id INT, vistas INT NOT NULL DEFAULT 1, PRIMARY KEY (dia, visitante));
           CREATE INDEX IF NOT EXISTS visitas_visitante ON visitas(visitante, dia);
           CREATE TABLE IF NOT EXISTS visitas_negocio (dia DATE NOT NULL, visitante TEXT NOT NULL, negocio_id INT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
             PRIMARY KEY (dia, visitante, negocio_id));`);
  await q(`CREATE TABLE IF NOT EXISTS pueblos (
             id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, departamento TEXT NOT NULL DEFAULT '',
             lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, radio_km REAL NOT NULL DEFAULT 5,
             creado TIMESTAMPTZ NOT NULL DEFAULT now());
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS pueblo_id INT REFERENCES pueblos(id) ON DELETE SET NULL;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'activo';
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS dueno TEXT;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS pueblo_solicitado TEXT;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS motivo_rechazo TEXT;
           ALTER TABLE negocios ADD COLUMN IF NOT EXISTS registrado_at TIMESTAMPTZ;`);
  const hayPueblos = await q('SELECT count(*)::int AS n FROM pueblos');
  if (!hayPueblos.rows[0].n) {
    const r = await q('INSERT INTO pueblos (nombre, departamento, lat, lng, radio_km) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [ZONA.nombre, process.env.ZONA_DEPARTAMENTO || 'Magdalena', ZONA.lat, ZONA.lng, ZONA.radioKm]);
    await q('UPDATE negocios SET pueblo_id=$1 WHERE pueblo_id IS NULL', [r.rows[0].id]);   // los negocios que ya existían son de El Difícil
  }
  const hayCatsProd = await q('SELECT count(*)::int AS n FROM categorias_producto');
  if (!hayCatsProd.rows[0].n) {
    const usadas = await q(`SELECT DISTINCT seccion FROM productos WHERE seccion <> ''`);
    const todas = [...CATEGORIAS_PRODUCTO_INICIALES];
    usadas.rows.forEach(r => { if (!todas.some(c => c.toLowerCase() === r.seccion.toLowerCase())) todas.push(r.seccion); });
    for (const [i, c] of todas.entries()) await q('INSERT INTO categorias_producto (nombre, orden) VALUES ($1,$2) ON CONFLICT (nombre) DO NOTHING', [c, i]);
  }
  const hayCats = await q('SELECT count(*)::int AS n FROM categorias');
  if (!hayCats.rows[0].n) {
    const usadas = await q('SELECT DISTINCT categoria FROM negocios');
    const todas = [...CATEGORIAS_INICIALES];
    usadas.rows.forEach(r => { if (r.categoria && !todas.some(c => c.toLowerCase() === r.categoria.toLowerCase())) todas.push(r.categoria); });
    for (const [i, c] of todas.entries()) await q('INSERT INTO categorias (nombre, orden) VALUES ($1,$2) ON CONFLICT (nombre) DO NOTHING', [c, i]);
  }
  const sinEnlace = await q('SELECT id, nombre FROM negocios WHERE enlace IS NULL ORDER BY id');
  for (const n of sinEnlace.rows) await q('UPDATE negocios SET enlace=$1 WHERE id=$2', [await enlaceLibre(n.nombre), n.id]);
  await corregirCentrosDePueblos();
  await cargasUnicas();
  await prepararPush();
  await q(`DELETE FROM sesiones WHERE creado < now() - interval '${DIAS_SESION} days'`);
}

// Productos que el admin pidió cargar una sola vez (no se repiten aunque luego se borren)
const ADIC_ENFRUTA_FRESAS = [['Minichip', 2000], ['Galletas Bridge', 2000], ['Galleta Festival', 2000], ['Chispitas de M&M', 2000],
  ['Galleta Milo', 2000], ['Galleta Nucita', 2000], ['Chocolatina Jet', 2000], ['Quipito', 2000], ['Tarjeta personalizada', 1000]].map(([nombre, precio]) => ({ nombre, precio }));
const ADIC_ENFRUTA_FRUTAS = [['Arequipe', 1000], ['Salsa de fresa', 1000], ['Crema de leche', 1000], ['Chantilly', 2000], ['Leche condensada', 1000],
  ['Queso', 2000], ['Helado', 2000], ['Chocolate', 1000], ['Tarjeta personalizada', 1000]].map(([nombre, precio]) => ({ nombre, precio }));
const CARGAS = [
  { clave: 'carga_lavariante_menu', negocio: 'LA VARIANTE', productos: [
    { nombre: 'Bocachico frito', precio: 25000, seccion: 'Pescados', img: 'variante_bocachico.jpg', descripcion: 'Bocachico frito, servido con arroz, patacones y ensalada.' },
    { nombre: 'Mojarra roja frita', precio: 25000, seccion: 'Pescados', img: 'variante_mojarra.jpg', descripcion: 'Mojarra roja frita, servida con arroz, patacones y ensalada.' },
    { nombre: 'Mojarra negra frita', precio: 25000, seccion: 'Pescados', img: 'variante_mojarra.jpg', descripcion: 'Mojarra negra frita, servida con arroz, patacones y ensalada.' },
    { nombre: 'Morocoyo en leche de coco', precio: 30000, seccion: 'En leche de coco', img: 'variante_morocoyo.jpg', descripcion: 'Plato individual. ¡Tradición de nuestra tierra!' },
    { nombre: 'Ñeque en leche de coco', precio: 30000, seccion: 'En leche de coco', img: 'variante_neque.jpg', descripcion: 'Plato individual con arroz, patacones y ensalada.' },
    { nombre: 'Pavo en leche de coco', precio: 24000, seccion: 'En leche de coco', img: 'variante_pavo.jpg', descripcion: 'Plato individual con arroz, patacón y ensalada.' },
    { nombre: 'Gallina en leche de coco', precio: 24000, seccion: 'En leche de coco', img: 'variante_gallina.jpg', descripcion: 'Plato individual con arroz, patacón y ensalada.' },
    { nombre: 'Conejo desmechado en leche de coco', precio: 22000, seccion: 'En leche de coco', img: 'variante_conejo.jpg', descripcion: 'Plato individual con arroz, yuca frita y ensalada.' },
    { nombre: 'Churrasco', precio: 22000, seccion: 'Carnes y pollo', img: 'variante_churrasco.jpg', descripcion: 'Churrasco asado, con arroz, papas fritas y ensalada.' },
    { nombre: 'Cerdo asado', precio: 20000, seccion: 'Carnes y pollo', img: 'variante_cerdo.jpg', descripcion: 'Cerdo asado, con arroz, papas fritas y ensalada.' },
    { nombre: 'Chicharrón', precio: 22000, seccion: 'Carnes y pollo', img: 'variante_chicharron.jpg', descripcion: 'Chicharrón crocante con limón y ensalada.' },
    { nombre: 'Pechuga asada', precio: 20000, seccion: 'Carnes y pollo', img: 'variante_pechuga.jpg', descripcion: 'Pechuga a la plancha, con arroz y ensalada.' },
    { nombre: 'Pechuga gratinada', precio: 24000, seccion: 'Carnes y pollo', img: 'variante_pechuga_gratinada.jpg', descripcion: 'Pechuga asada gratinada con queso, con arroz y ensalada.' },
  ] },
  { clave: 'carga_enfruta2_menu', negocio: 'Enfruta2_df', productos: [
    { nombre: 'Whitecreamy', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_esp_1.jpg', descripcion: 'Fresas, crema, chantilly, Piazza y leche condensada.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Chocofress', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_fresas_1.jpg', descripcion: 'Fresas, crema, chantilly, chocolate y Oreo.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Creamquipiito', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_fresas_1.jpg', descripcion: 'Fresas, crema, chantilly, arequipe y brownie.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Fresmeren', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_esp_1.jpg', descripcion: 'Fresas, crema, chantilly y merengue.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Frublea', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_fresas_2.jpg', descripcion: 'Fresas, crema, obleas, arequipe y chantilly.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Fruticrem', precio: 15000, seccion: 'Fresas con crema', img: 'enfruta_esp_1.jpg', descripcion: 'Frutas, crema y chantilly.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Chantycrem', precio: 16000, seccion: 'Fresas con crema', img: 'enfruta_esp_2.jpg', descripcion: 'Fresas, chantilly y Chocogol.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Blackcream', precio: 15000, seccion: 'Productos especiales', img: 'enfruta_fresas_1.jpg', descripcion: 'Fresas con crema, Oreo de vainilla o chocolate y chantilly.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Milocream', precio: 15000, seccion: 'Productos especiales', img: 'enfruta_esp_2.jpg', descripcion: 'Fresas con crema, Milo y chantilly.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Nucicream', precio: 15000, seccion: 'Productos especiales', img: 'enfruta_fresas_2.jpg', descripcion: 'Fresas con crema, Nucita, topping de tu gusto y chantilly.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'Brownie con helado', precio: 12000, seccion: 'Brownie con helado', img: 'enfruta_brownie.jpg', descripcion: 'Brownie con helado.', adicionales: ADIC_ENFRUTA_FRESAS },
    { nombre: 'La Griega', precio: 16000, seccion: 'Frutas', img: 'enfruta_frutas_1.jpg', descripcion: 'Frutas con base de yogurt griego.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'La Sencilla', precio: 8000, seccion: 'Frutas', img: 'enfruta_frutas_1.jpg', descripcion: 'Solo frutas.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'Manjar', precio: 9000, seccion: 'Frutas', img: 'enfruta_frutas_2.jpg', descripcion: 'Ensalada de frutas con arequipe.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'Creamyy', precio: 9000, seccion: 'Frutas', img: 'enfruta_crema.jpg', descripcion: 'Frutas con crema de leche.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'La Lecherita', precio: 9000, seccion: 'Frutas', img: 'enfruta_crema.jpg', descripcion: 'Frutas con leche condensada.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'Yogui', precio: 14000, seccion: 'Frutas', img: 'enfruta_frutas_1.jpg', descripcion: 'Frutas con yogurt de tu elección.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'Gelato', precio: 14000, seccion: 'Frutas', img: 'enfruta_frutas_2.jpg', descripcion: 'Frutas con helado de tu preferencia.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'Cheesy', precio: 10000, seccion: 'Frutas', img: 'enfruta_crema.jpg', descripcion: 'Frutas con queso.', adicionales: ADIC_ENFRUTA_FRUTAS },
    { nombre: 'La Favorita', precio: 9000, seccion: 'Frutas', img: 'enfruta_granola.jpg', descripcion: 'Frutas con granola.', adicionales: ADIC_ENFRUTA_FRUTAS },
  ] },
  { clave: 'carga_gordita_menu', negocio: 'La gordita del sazón', productos: [
    { nombre: 'Sancocho', precio: 15000, seccion: 'Sopas', img: 'gordita_sancocho.jpg', descripcion: 'Sancocho tradicional servido con su acompañamiento.' },
    { nombre: 'Pollo frito', precio: 15000, seccion: 'Fritos', img: 'gordita_pollo_frito.jpg', descripcion: 'Presa de pollo frito, crocante por fuera y jugoso por dentro.' },
    { nombre: 'Pescado frito (mediano)', precio: 20000, seccion: 'Fritos', img: 'gordita_pescado.jpg', descripcion: 'Pescado frito entero, tamaño mediano.' },
    { nombre: 'Pescado frito (grande)', precio: 25000, seccion: 'Fritos', img: 'gordita_pescado.jpg', descripcion: 'Pescado frito entero, tamaño grande.' },
    { nombre: 'Chicharrón', precio: 15000, seccion: 'Fritos', img: 'gordita_chicharron.jpg', descripcion: 'Chicharrón de cerdo bien tostadito.' },
    { nombre: 'Cerdo asado', precio: 15000, seccion: 'Asados', img: 'gordita_cerdo_asado.jpg', descripcion: 'Carne de cerdo asada a la brasa.' },
    { nombre: 'Carne asada', precio: 15000, seccion: 'Asados', img: 'gordita_carne_asada.jpg', descripcion: 'Carne de res asada.' },
    { nombre: 'Pechuga asada', precio: 15000, seccion: 'Asados', img: 'gordita_pechuga.jpg', descripcion: 'Pechuga de pollo asada.' },
    { nombre: 'Lengua en salsa', precio: 15000, seccion: 'En salsa', img: 'gordita_lengua.jpg', descripcion: 'Lengua de res en salsa criolla.' },
    { nombre: 'Muchacho en salsa', precio: 15000, seccion: 'En salsa', img: 'gordita_muchacho.jpg', descripcion: 'Muchacho de res en salsa.' },
    { nombre: 'Costilla de cerdo en salsa BBQ', precio: 15000, seccion: 'En salsa', img: 'gordita_costilla.jpg', descripcion: 'Costilla de cerdo bañada en salsa BBQ.' },
    { nombre: 'Carne desmechada', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_desmechada.jpg', descripcion: 'Carne de res desmechada en hogao.' },
    { nombre: 'Carne molida', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_molida.jpg', descripcion: 'Carne molida guisada.' },
    { nombre: 'Conejo desmechado', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_conejo.jpg', descripcion: 'Conejo desmechado y guisado.' },
    { nombre: 'Carne guisada', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_carne_guisada.jpg', descripcion: 'Carne de res guisada.' },
    { nombre: 'Cerdo guisado', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_cerdo_guisado.jpg', descripcion: 'Carne de cerdo guisada.' },
    { nombre: 'Mondongo guisado', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_mondongo.jpg', descripcion: 'Mondongo guisado.' },
    { nombre: 'Gallina guisada', precio: 15000, seccion: 'Guisados y desmechados', img: 'gordita_gallina.jpg', descripcion: 'Gallina criolla guisada.' },
  ] },
  { clave: 'carga_kami_maracumango', negocio: 'Paletas Kami', productos: [{ nombre: 'Maracumango', precio: 2000, descripcion: 'Paleta artesanal de maracuyá y mango', seccion: '' }] },
  { clave: 'carga_charlotte_menu', negocio: 'Charlotte Restaurante', productos: [
    { nombre: 'Hamburguesa sencilla', precio: 15000, seccion: 'Hamburguesas', img: 'charlotte_hamburguesa.jpg',
      descripcion: 'Pan de ajonjolí, tomate, cebolla caramelizada, lechuga crespa, carne de res (180 g), queso mozzarella y jamón.' },
    { nombre: 'Hamburguesa Carlota', precio: 20000, seccion: 'Hamburguesas', img: 'charlotte_hamburguesa.jpg',
      descripcion: 'Pan de ajonjolí, tomate, cebolla caramelizada, tocineta, carne de res (180 g), queso mozzarella, queso costeño, salchicha ranchera y chicharrón.' },
    { nombre: 'Hamburguesa Carlota doble', precio: 25000, seccion: 'Hamburguesas', img: 'charlotte_hamburguesa.jpg',
      descripcion: 'Todo el sabor de la Carlota con doble porción de carne de res (180 g c/u).' },
    { nombre: 'Salchipapa Carlota', precio: 18000, seccion: 'Salchipapas', img: 'charlotte_salchipapa.jpg',
      descripcion: 'Papa, carne desmechada, chicharrón, queso costeño asado, queso mozzarella, salchicha premium, maíz tierno, pollo desmechado en salsa y tocineta.' },
    { nombre: 'Salchipapa Carlota sencilla', precio: 15000, seccion: 'Salchipapas', img: 'charlotte_salchipapa.jpg',
      descripcion: 'Papa, lechuga, chicharrón, chorizo, salchicha y queso fundido.' },
  ] },
  { clave: 'carga_cerodieta_menu', negocio: 'CeroDieta', productos: [{"nombre": "Salchipapa especial", "precio": 18000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Ranchipollo", "precio": 18000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa ranchera", "precio": 17000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa mixta", "precio": 18000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Choripollo", "precio": 16000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Butipapa", "precio": 16000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa sencilla", "precio": 13000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 2 personas", "precio": 17000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 3 personas", "precio": 22000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 4 personas", "precio": 32000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 5 personas", "precio": 37000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 6 personas", "precio": 42000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 7 personas", "precio": 47000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Salchipapa familiar · 8 personas", "precio": 60000, "seccion": "Salchipapas", "descripcion": ""}, {"nombre": "Perro sencillo", "precio": 7000, "seccion": "Perros", "descripcion": ""}, {"nombre": "Perro ranchero", "precio": 13000, "seccion": "Perros", "descripcion": ""}, {"nombre": "Perro suizo", "precio": 17000, "seccion": "Perros", "descripcion": ""}, {"nombre": "Choriperro", "precio": 13000, "seccion": "Perros", "descripcion": ""}, {"nombre": "Butiperro", "precio": 13000, "seccion": "Perros", "descripcion": ""}, {"nombre": "Hamburguesa sencilla", "precio": 14000, "seccion": "Hamburguesas", "descripcion": ""}, {"nombre": "Hamburguesa doble carne", "precio": 18000, "seccion": "Hamburguesas", "descripcion": ""}, {"nombre": "Hamburguesa carne y pollo", "precio": 18000, "seccion": "Hamburguesas", "descripcion": ""}, {"nombre": "Punta gorda", "precio": 28000, "seccion": "Carnes", "descripcion": ""}, {"nombre": "Pechuga", "precio": 18000, "seccion": "Carnes", "descripcion": ""}, {"nombre": "Chorizo", "precio": 8000, "seccion": "Carnes", "descripcion": ""}, {"nombre": "Picada 4 carnes", "precio": 30000, "seccion": "Carnes", "descripcion": ""}, {"nombre": "Jugo de guanábana", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de zapote", "precio": 9000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de maracuyá", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de mora", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de lulo", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de níspero", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Milo", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de fresa", "precio": 8000, "seccion": "Jugos", "descripcion": ""}, {"nombre": "Jugo de tomate de árbol", "precio": 8000, "seccion": "Jugos", "descripcion": ""}] },
];
// QR de pago que el admin pidió poner a un negocio (una sola vez)
const CARGAS_QR = [
  { clave: 'carga_qr_michepop_1', negocio_id: 9, nombre_empieza: 'Miche Pop', archivo: 'michepop_qr.jpg' },
];
async function cargasUnicas() {
  for (const c of CARGAS_QR) {
    try {
      if ((await q('SELECT 1 FROM ajustes_app WHERE clave=$1', [c.clave])).rowCount) continue;
      const n = (await q('SELECT id, qr_id FROM negocios WHERE id=$1 AND nombre LIKE $2', [c.negocio_id, c.nombre_empieza + '%'])).rows[0];
      if (!n) { console.log('Carga de QR omitida (negocio no encontrado):', c.nombre_empieza); continue; }
      const datos = require('fs').readFileSync(require('path').join(__dirname, 'semillas', c.archivo));
      const img = (await q('INSERT INTO imagenes (mime, datos) VALUES ($1,$2) RETURNING id', ['image/jpeg', datos])).rows[0].id;
      await q('UPDATE negocios SET qr_id=$1 WHERE id=$2', [img, n.id]);
      if (n.qr_id) await q('DELETE FROM imagenes WHERE id=$1', [n.qr_id]).catch(() => {});
      await q('INSERT INTO ajustes_app (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO NOTHING', [c.clave, new Date().toISOString()]);
      console.log('QR de pago cargado en', c.nombre_empieza, '(antes:', n.qr_id || 'sin QR', ')');
    } catch (e) { console.error('carga', c.clave, e.message); }
  }
  for (const c of CARGAS) {
    try {
      if ((await q('SELECT 1 FROM ajustes_app WHERE clave=$1', [c.clave])).rowCount) continue;
      const n = (await q('SELECT id FROM negocios WHERE nombre=$1', [c.negocio])).rows;
      if (n.length !== 1) { console.log('Carga omitida (negocio no encontrado):', c.negocio); continue; }
      let creados = 0; const fotos = {};
      for (const pr of c.productos) {
        const ya = await q('SELECT 1 FROM productos WHERE negocio_id=$1 AND lower(nombre)=lower($2)', [n[0].id, pr.nombre]);
        if (ya.rowCount) continue;
        if (pr.seccion && !(await q('SELECT 1 FROM categorias_producto WHERE lower(nombre)=lower($1)', [pr.seccion])).rowCount)
          await q('INSERT INTO categorias_producto (nombre, orden) VALUES ($1, (SELECT COALESCE(max(orden),0)+1 FROM categorias_producto))', [pr.seccion]);
        let imgId = null;
        if (pr.img) {   // cada producto lleva su propia copia de la foto, para que el negocio pueda cambiarla sin afectar a los demás
          fotos[pr.img] = fotos[pr.img] || require('fs').readFileSync(require('path').join(__dirname, 'semillas', pr.img));
          imgId = (await q('INSERT INTO imagenes (mime, datos) VALUES ($1,$2) RETURNING id', ['image/jpeg', fotos[pr.img]])).rows[0].id;
        }
        await q('INSERT INTO productos (negocio_id, nombre, precio, descripcion, seccion, img_id, adicionales) VALUES ($1,$2,$3,$4,$5,$6,$7)', [n[0].id, pr.nombre, pr.precio, pr.descripcion || '', pr.seccion || '', imgId, JSON.stringify(pr.adicionales || [])]);
        creados++;
      }
      await q('INSERT INTO ajustes_app (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO NOTHING', [c.clave, new Date().toISOString()]);
      console.log('Carga ' + c.clave + ': ' + creados + ' productos creados en ' + c.negocio);
    } catch (e) { console.error('carga', c.clave, e.message); }
  }
}
// Si ningún negocio de un pueblo queda dentro de su zona (centro mal ubicado), el centro pasa a ser el promedio de sus negocios
async function corregirCentrosDePueblos() {
  const ps = await q('SELECT * FROM pueblos');
  for (const p of ps.rows) {
    const ns = (await q('SELECT lat, lng FROM negocios WHERE pueblo_id=$1 AND lat IS NOT NULL', [p.id])).rows;
    if (!ns.length || ns.some(n => distanciaKm(n.lat, n.lng, p.lat, p.lng) <= p.radio_km)) continue;
    const lat = ns.reduce((a, n) => a + n.lat, 0) / ns.length, lng = ns.reduce((a, n) => a + n.lng, 0) / ns.length;
    await q('UPDATE pueblos SET lat=$1, lng=$2 WHERE id=$3', [lat, lng, p.id]);
    console.log('Centro del pueblo corregido:', p.nombre, '->', lat.toFixed(5), lng.toFixed(5));
  }
}
// ---------- pueblos ----------
// Un pueblo se crea solo cuando un negocio guarda su ubicación y no cae dentro de ningún pueblo existente.
// El nombre se busca en OpenStreetMap (Nominatim); si no responde, se le pide al negocio que lo escriba.
const sinTildes = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
async function puebloCercano(lat, lng, holguraKm = 0) {
  const r = await q('SELECT * FROM pueblos');
  let mejor = null, mejorD = Infinity;
  for (const p of r.rows) {
    const d = distanciaKm(lat, lng, p.lat, p.lng);
    if (d <= p.radio_km + holguraKm && d < mejorD) { mejor = p; mejorD = d; }
  }
  return mejor;
}
async function nominatim(ruta) {
  const r = await fetch((process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/') + ruta, {
    headers: { 'User-Agent': 'PideYa/1.0 (+https://pidedificil.online)', 'Accept-Language': 'es' }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('nominatim ' + r.status);
  return r.json();
}
async function nombreDelLugar(lat, lng) {
  try {
    const j = await nominatim(`reverse?format=jsonv2&zoom=14&addressdetails=1&lat=${lat}&lon=${lng}`);
    const a = j.address || {};
    // Primero el pueblo o corregimiento donde está el negocio; el municipio solo si no hay nada más cercano
    const nombre = a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || a.county;
    return nombre ? { nombre: texto(nombre, 60), departamento: texto(a.state || '', 60) } : null;
  } catch (e) { console.error('No se pudo buscar el nombre del pueblo:', e.message); return null; }
}
async function centroDelPueblo(nombre, departamento, lat, lng) {
  try {
    const j = await nominatim(`search?format=jsonv2&limit=1&countrycodes=co&q=${encodeURIComponent([nombre, departamento].filter(Boolean).join(', '))}`);
    if (j[0]) {
      const c = { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) };
      // Solo se usa si queda muy cerca del negocio; si no (p. ej. el centro de todo el municipio), el centro es el negocio
      if (distanciaKm(c.lat, c.lng, lat, lng) <= 2.5) return c;
    }
  } catch (e) {}
  return { lat, lng };
}
// Devuelve el pueblo (existente o nuevo) para una ubicación; null si hace falta que el negocio escriba el nombre
async function puebloParaUbicacion(lat, lng, nombreManual) {
  const cerca = await puebloCercano(lat, lng);
  if (cerca) return cerca;
  const info = nombreManual ? { nombre: texto(nombreManual, 60), departamento: '' } : await nombreDelLugar(lat, lng);
  if (!info || info.nombre.length < 3) return null;
  const todos = await q('SELECT * FROM pueblos');
  const igual = todos.rows.find(x => sinTildes(x.nombre) === sinTildes(info.nombre) && distanciaKm(lat, lng, x.lat, x.lng) <= 30);
  if (igual) return igual;
  const c = await centroDelPueblo(info.nombre, info.departamento, lat, lng);
  const r = await q('INSERT INTO pueblos (nombre, departamento, lat, lng, radio_km) VALUES ($1,$2,$3,$4,5) RETURNING *', [info.nombre, info.departamento, c.lat, c.lng]);
  console.log('Pueblo nuevo creado:', info.nombre, info.departamento);
  return r.rows[0];
}
const puebloPublico = p => p && { id: p.id, nombre: p.nombre, departamento: p.departamento, lat: p.lat, lng: p.lng, radio_km: p.radio_km };

// ---------- categorías ----------
const CATEGORIAS_INICIALES = ['Hamburguesas', 'Perros', 'Salchipapas', 'Pizzas', 'Comidas rápidas', 'Pollo asado', 'Asados', 'Almuerzos',
  'Desayunos', 'Empanadas', 'Mariscos', 'Postres', 'Helados', 'Jugos', 'Bebidas', 'Panadería', 'Tienda', 'Droguería'];
const CATEGORIAS_PRODUCTO_INICIALES = ['Combos', 'Hamburguesas', 'Perros', 'Salchipapas', 'Pizzas', 'Pollo', 'Carnes', 'Almuerzos',
  'Entradas', 'Acompañantes', 'Adicionales', 'Bebidas', 'Jugos', 'Postres', 'Helados', 'Desayunos'];
async function categoriaProductoValida(valor) {
  const c = texto(valor, 40);
  if (!c) return '';                       // sin categoría es válido
  const r = await q('SELECT nombre FROM categorias_producto WHERE lower(nombre)=lower($1)', [c]);
  if (!r.rows[0]) err('Esa categoría de producto no existe. Elige una de la lista');
  return r.rows[0].nombre;
}
async function categoriaValida(valor) {
  const c = texto(valor, 40);
  if (!c) err('Elige la categoría');
  const r = await q('SELECT nombre FROM categorias WHERE lower(nombre)=lower($1)', [c]);
  if (!r.rows[0]) err('Esa categoría no existe. Elige una de la lista');
  return r.rows[0].nombre;
}

// ---------- enlace directo de cada negocio (pidedificil.online/nombre-del-negocio) ----------
const RESERVADOS = new Set(['registro', 'registrate', 'api', 'img', 'sw.js', 'manifest.json', 'icono-192.png', 'icono-512.png', 'admin', 'panel', 'pedido', 'pedidos',
  'negocio', 'negocios', 'login', 'salud', 'ayuda', 'terminos', 'privacidad', 'buscar', 'carrito', 'pidedificil', 'pideya']);
const aEnlace = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
const enlaceValido = e => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(e) && e.length >= 3 && e.length <= 40 && !RESERVADOS.has(e);
async function enlaceLibre(nombre, exceptoId = 0) {
  let base = aEnlace(nombre); if (base.length < 3 || RESERVADOS.has(base)) base = (base + '-negocio').replace(/^-/, '');
  for (let i = 1; i < 500; i++) {
    const e = i === 1 ? base : `${base.slice(0, 36)}-${i}`;
    const r = await q('SELECT 1 FROM negocios WHERE enlace=$1 AND id<>$2', [e, exceptoId]);
    if (!r.rows.length) return e;
  }
  return base + '-' + Date.now().toString(36);
}

// ---------- notificaciones push ----------
// Las claves VAPID se crean solas la primera vez y se guardan en la base, así no hay que configurar nada en Render.
let pushListo = false, VAPID_PUBLICA = '';
async function prepararPush() {
  let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) {
    const r = await q(`SELECT clave, valor FROM ajustes_app WHERE clave IN ('vapid_publica','vapid_privada')`);
    const m = Object.fromEntries(r.rows.map(x => [x.clave, x.valor]));
    if (m.vapid_publica && m.vapid_privada) { pub = m.vapid_publica; priv = m.vapid_privada; }
    else {
      const k = webpush.generateVAPIDKeys(); pub = k.publicKey; priv = k.privateKey;
      await q(`INSERT INTO ajustes_app (clave, valor) VALUES ('vapid_publica',$1),('vapid_privada',$2) ON CONFLICT (clave) DO NOTHING`, [pub, priv]);
      const r2 = await q(`SELECT clave, valor FROM ajustes_app WHERE clave IN ('vapid_publica','vapid_privada')`);
      const m2 = Object.fromEntries(r2.rows.map(x => [x.clave, x.valor])); pub = m2.vapid_publica; priv = m2.vapid_privada;
    }
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://pidedificil.online', pub, priv);
  VAPID_PUBLICA = pub; pushListo = true;
}
// Envía a todos los celulares guardados. Nunca hace fallar el pedido: si algo sale mal, solo se registra.
async function enviarA(tabla, filtro, valor, datos) {
  if (!pushListo) return;
  try {
    const r = await q(`SELECT id, endpoint, p256dh, auth FROM ${tabla} WHERE ${filtro}=$1`, [valor]);
    await Promise.all(r.rows.map(async sub => {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(datos), { TTL: 3600, urgency: 'high' });
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await q(`DELETE FROM ${tabla} WHERE id=$1`, [sub.id]);
        else console.error('push falló', e.statusCode || '', e.body || e.message);
      }
    }));
  } catch (e) { console.error('push error', e.message); }
}
const enviarPush = (negocioId, datos) => enviarA('push_subs', 'negocio_id', negocioId, datos);
const enviarPushCliente = (pedidoId, datos) => enviarA('push_clientes', 'pedido_id', pedidoId, datos);

// ---------- utilidades ----------
class ErrorApp extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const err = (msg, status) => { throw new ErrorApp(msg, status); };
const texto = (v, max) => String(v ?? '').trim().slice(0, max);
const entero = v => { const n = parseInt(String(v ?? '').replace(/[^\d-]/g, ''), 10); return Number.isFinite(n) ? n : NaN; };

function hashClave(clave) {
  const sal = crypto.randomBytes(16).toString('hex');
  return sal + ':' + crypto.scryptSync(clave, sal, 64).toString('hex');
}
function claveValida(clave, guardada) {
  const [sal, h] = String(guardada).split(':');
  if (!sal || !h) return false;
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(String(clave), sal, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function igualSeguro(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
// WhatsApp en formato internacional para wa.me (Colombia +57 por defecto)
function normalizarWhats(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 10 && d.startsWith('3')) d = '57' + d;
  return d;
}
const ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const nuevoCodigo = () => Array.from(crypto.randomBytes(6), b => ALFABETO[b % ALFABETO.length]).join('');
const urlImg = id => id ? '/img/' + id : null;

async function guardarImagen(file, privada = false, cliente = q) {
  if (!file) return null;
  if (!/^image\//.test(file.mimetype)) err('El archivo debe ser una imagen');
  const r = await cliente(`INSERT INTO imagenes (mime, datos, privada) VALUES ($1,$2,$3) RETURNING id`, [file.mimetype, file.buffer, privada]);
  return r.rows[0].id;
}
const borrarImagen = id => id ? q('DELETE FROM imagenes WHERE id=$1', [id]) : null;

// ---------- horario (igual que en la página, hora de Colombia) ----------
const HORARIO_DEFECTO = { siempre: false, abre: '10:00', cierra: '22:00', dias: [0, 1, 2, 3, 4, 5, 6], pausado: false };
function ahora() {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), min: parseInt(g('hour'), 10) * 60 + parseInt(g('minute'), 10) };
}
const aMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
// Horario de un día (0 = domingo): {abre, cierra} o null si ese día no atiende.
// Con por_dia cada día tiene su propio horario (h.semana[d]); si no, es el mismo para los días marcados.
function franjaDia(h, d) {
  if (h.por_dia && Array.isArray(h.semana)) { const f = h.semana[d]; return f && f.abre && f.cierra ? f : null; }
  return h.dias.includes(d) ? { abre: h.abre, cierra: h.cierra } : null;
}
function estaAbierto(horario) {
  const h = Object.assign({}, HORARIO_DEFECTO, horario || {});
  if (h.pausado) return false;
  if (h.siempre) return true;
  const { dow, min } = ahora(), hoy = franjaDia(h, dow), ayer = franjaDia(h, (dow + 6) % 7);
  if (hoy) { const a = aMin(hoy.abre), c = aMin(hoy.cierra); if (a < c ? min >= a && min < c : min >= a) return true; }
  if (ayer) { const a = aMin(ayer.abre), c = aMin(ayer.cierra); if (a > c && min < c) return true; }   // venía abierto desde anoche
  return false;
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
const subir = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1 } });
const conArchivo = campo => (req, res, next) => subir.single(campo)(req, res, e => {
  if (e) return res.status(400).json({ error: e.code === 'LIMIT_FILE_SIZE' ? 'La imagen es muy pesada (máximo 6 MB)' : 'No se pudo recibir el archivo' });
  next();
});
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// sesión
async function leerSesion(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const r = await q(`SELECT tipo, negocio_id FROM sesiones WHERE token=$1 AND creado > now() - interval '${DIAS_SESION} days'`, [m[1]]);
  return r.rows[0] || null;
}
const soloAdmin = h(async (req, res, next) => {
  const s = await leerSesion(req);
  if (!s || s.tipo !== 'admin') err('Tu sesión venció. Entra de nuevo.', 401);
  next();
});
const soloNegocio = h(async (req, res, next) => {
  const s = await leerSesion(req);
  if (!s || s.tipo !== 'negocio' || !s.negocio_id) err('Tu sesión venció. Entra de nuevo.', 401);
  req.negocioId = s.negocio_id; next();
});

// límite simple de intentos (login y pedidos)
const intentos = new Map();
function limitar(clave, max, ventanaMs) {
  const t = Date.now(), lista = (intentos.get(clave) || []).filter(x => t - x < ventanaMs);
  if (lista.length >= max) err('Demasiados intentos. Espera unos minutos y vuelve a intentar.', 429);
  lista.push(t); intentos.set(clave, lista);
}
// Limpieza diaria: capturas de pago y ubicaciones de pedidos con más de 90 días; avisos de clientes de más de 7 días.
async function limpiarDatosViejos() {
  try {
    const r = await q(`UPDATE pedidos SET comprobante_id=NULL WHERE comprobante_id IS NOT NULL AND creado < now() - interval '90 days'
                       AND estado IN ('entregado','rechazado') RETURNING (SELECT 1)`);
    await q(`DELETE FROM imagenes i WHERE i.privada AND i.creado < now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM pedidos p WHERE p.comprobante_id=i.id)`);
    await q(`UPDATE pedidos SET cliente_lat=NULL, cliente_lng=NULL WHERE cliente_lat IS NOT NULL AND creado < now() - interval '90 days'`);
    await q(`DELETE FROM visitas WHERE dia < current_date - 400`); await q(`DELETE FROM visitas_negocio WHERE dia < current_date - 400`);
    await q(`DELETE FROM push_clientes c USING pedidos p WHERE p.id=c.pedido_id AND p.creado < now() - interval '7 days'`);
    await q(`DELETE FROM sesiones WHERE creado < now() - interval '${DIAS_SESION} days'`);
    if (r.rowCount) console.log('Limpieza: se borraron ' + r.rowCount + ' capturas de pago viejas');
  } catch (e) { console.error('limpieza', e.message); }
}
setTimeout(limpiarDatosViejos, 60e3).unref(); setInterval(limpiarDatosViejos, 24 * 3600e3).unref();
setInterval(() => { const t = Date.now(); for (const [k, v] of intentos) if (!v.some(x => t - x < 3600e3)) intentos.delete(k); }, 600e3).unref();

app.get('/api/pueblos', h(async (req, res) => {
  const r = await q(`SELECT p.*, (SELECT count(*)::int FROM negocios n WHERE n.pueblo_id=p.id AND n.estado='activo') AS negocios FROM pueblos p ORDER BY p.nombre`);
  res.json(r.rows.map(p => ({ ...puebloPublico(p), negocios: p.negocios })));
}));
app.get('/api/salud', h(async (req, res) => { await q('SELECT 1'); res.json({ ok: true }); }));

// ---------- público ----------
const productoPublico = p => ({ id: p.id, nombre: p.nombre, precio: p.precio, descripcion: p.descripcion, seccion: p.seccion, img: urlImg(p.img_id), agotado: p.agotado, adicionales: p.adicionales || [] });

// Registro anónimo de visitas (para las estadísticas del admin)
const hoyBogota = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
app.post('/api/visita', h(async (req, res) => {
  limitar('visita:' + req.ip, 400, 60 * 60e3);
  const b = req.body || {}, v = String(b.v || '');
  if (!/^[a-z0-9]{16,40}$/.test(v)) return res.status(204).end();
  const dia = hoyBogota(), pueblo = entero(b.pueblo_id) > 0 ? entero(b.pueblo_id) : null, negocio = entero(b.negocio_id) > 0 ? entero(b.negocio_id) : null;
  if (b.pagina) await q(`INSERT INTO visitas (dia, visitante, pueblo_id) VALUES ($1,$2,$3)
    ON CONFLICT (dia, visitante) DO UPDATE SET vistas = visitas.vistas + 1, pueblo_id = COALESCE(EXCLUDED.pueblo_id, visitas.pueblo_id)`, [dia, v, pueblo]);
  else if (pueblo) await q(`INSERT INTO visitas (dia, visitante, pueblo_id) VALUES ($1,$2,$3) ON CONFLICT (dia, visitante) DO UPDATE SET pueblo_id = EXCLUDED.pueblo_id`, [dia, v, pueblo]);
  if (negocio) await q(`INSERT INTO visitas_negocio (dia, visitante, negocio_id) SELECT $1,$2,id FROM negocios WHERE id=$3 ON CONFLICT DO NOTHING`, [dia, v, negocio]);
  res.status(204).end();
}));

app.get('/api/negocios', h(async (req, res) => {
  const [ns, ps] = await Promise.all([
    q(`SELECT * FROM negocios WHERE pueblo_id IS NOT NULL AND estado='activo' ORDER BY nombre`),
    q('SELECT * FROM productos ORDER BY seccion, id')
  ]);
  res.json(ns.rows.map(n => ({
    id: n.id, nombre: n.nombre, categoria: n.categoria, whatsapp: n.whatsapp, domicilio: n.domicilio, pueblo_id: n.pueblo_id,
    por_km: n.lat != null ? n.por_km : 0, lat: n.lat, lng: n.lng, enlace: n.enlace,
    recoger: n.recoger, recoger_efectivo: n.recoger_efectivo, direccion: n.direccion, mesas: n.mesas_activo ? n.mesas_cantidad : 0,
    horario: n.horario, img: urlImg(n.img_id), qr: urlImg(n.qr_id),
    productos: ps.rows.filter(p => p.negocio_id === n.id).map(productoPublico)
  })));
}));

app.get('/img/:id', h(async (req, res) => {
  const id = entero(req.params.id);
  const r = Number.isFinite(id) ? await q('SELECT mime, datos FROM imagenes WHERE id=$1 AND privada=false', [id]) : { rows: [] };
  if (!r.rows[0]) return res.status(404).send('No encontrada');
  res.set('Content-Type', r.rows[0].mime).set('Cache-Control', 'public, max-age=31536000, immutable').send(r.rows[0].datos);
}));

app.post('/api/login', h(async (req, res) => {
  limitar('login:' + req.ip, 20, 10 * 60e3);
  const usuario = texto(req.body.usuario, 60).toLowerCase(), clave = String(req.body.clave || '');
  if (!usuario || !clave) err('Escribe tu usuario y tu clave');
  let tipo = null, negocioId = null;
  if (usuario === ADMIN_USER) {
    if (!ADMIN_PASS) err('El administrador aún no tiene clave. Configura ADMIN_PASS en Render.');
    if (igualSeguro(clave, ADMIN_PASS)) tipo = 'admin';
  } else {
    const r = await q('SELECT id, clave_hash, estado, motivo_rechazo FROM negocios WHERE usuario=$1', [usuario]);
    if (r.rows[0] && claveValida(clave, r.rows[0].clave_hash)) {
      if (r.rows[0].estado === 'rechazado') err('Tu registro no fue aprobado' + (r.rows[0].motivo_rechazo ? ': ' + r.rows[0].motivo_rechazo : '.') + ' Si crees que es un error, escríbenos.', 403);
      tipo = 'negocio'; negocioId = r.rows[0].id;
    }
  }
  if (!tipo) err('Usuario o clave incorrectos', 401);
  const token = crypto.randomBytes(32).toString('hex');
  await q('INSERT INTO sesiones (token, tipo, negocio_id) VALUES ($1,$2,$3)', [token, tipo, negocioId]);
  res.json({ token, tipo });
}));

// ---------- registro de negocios (queda pendiente hasta que el admin lo apruebe) ----------
app.post('/api/registro', conArchivo('img'), h(async (req, res) => {
  limitar('registro:' + req.ip, 5, 60 * 60e3);
  const b = req.body || {};
  const { nombre, whatsapp } = datosNegocioValidos(b), categoria = await categoriaValida(b.categoria);
  const dueno = texto(b.dueno, 80), usuario = texto(b.usuario, 40).toLowerCase(), clave = String(b.clave || '');
  if (dueno.length < 3) err('Escribe tu nombre (el del dueño o encargado)');
  if (!/^[a-z0-9._-]{3,40}$/.test(usuario)) err('El usuario debe tener mínimo 3 letras o números, sin espacios');
  if (usuario === ADMIN_USER) err('Ese usuario no está disponible');
  if (clave.length < 6) err('La clave debe tener mínimo 6 caracteres');
  if (b.acepta_terminos !== '1') err('Debes aceptar los términos y la política de privacidad');
  const ex = await q('SELECT 1 FROM negocios WHERE usuario=$1', [usuario]);
  if (ex.rows.length) err('Ese usuario ya existe, elige otro');
  // Ubicación del celular con el que se registra (se hace estando en el negocio)
  const lat = parseFloat(b.lat), lng = parseFloat(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) err('Necesitamos la ubicación del negocio. Activa la ubicación y haz el registro estando en el negocio.');
  if (lat < -5 || lat > 14 || lng < -82 || lng > -66) err('Esa ubicación no está en Colombia. Haz el registro estando en el negocio.');
  let pz = null;
  try { pz = await puebloParaUbicacion(lat, lng); } catch (e) { console.log('Registro: no se pudo asignar pueblo', e.message); }
  const imgId = await guardarImagen(req.file);
  await q(`INSERT INTO negocios (nombre, usuario, clave_hash, whatsapp, categoria, img_id, enlace, estado, dueno, pueblo_solicitado, registrado_at, lat, lng, pueblo_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'pendiente',$8,$9, now(), $10, $11, $12)`, [nombre, usuario, hashClave(clave), whatsapp, categoria, imgId, await enlaceLibre(nombre), dueno, pz ? pz.nombre : null, lat, lng, pz ? pz.id : null]);
  console.log('Nuevo negocio registrado (pendiente):', nombre, '->', pz ? pz.nombre : 'sin pueblo (lo asigna el admin)');
  res.json({ ok: true });
}));

// ---------- pedidos (cliente) ----------
// Arma los ítems de un pedido con los precios y adicionales actuales del negocio
async function armarItems(n, pedidos) {
  const pr = await q('SELECT * FROM productos WHERE negocio_id=$1', [n.id]);
  const items = [];
  for (const it of pedidos) {
    const p = pr.rows.find(x => x.id === entero(it.id)), cant = entero(it.cantidad);
    if (!p || p.agotado) err('Uno de los productos se agotó o ya no está. Revisa tu pedido.');
    if (!(cant >= 1 && cant <= 99)) err('Cantidad no válida');
    const pedidosAd = Array.isArray(it.adicionales) ? it.adicionales.map(x => sinTildes(x)) : [];
    const disp = p.adicionales || [];
    if (pedidosAd.some(x => !disp.some(a => sinTildes(a.nombre) === x))) err('Uno de los adicionales de ' + p.nombre + ' ya no está. Revisa tu pedido.');
    const ads = disp.filter(a => pedidosAd.includes(sinTildes(a.nombre))).map(a => ({ nombre: a.nombre, precio: a.precio }));
    const unidad = p.precio + ads.reduce((s, a) => s + a.precio, 0), clave = ads.map(a => a.nombre).join('|');
    const previo = items.find(x => x.id === p.id && (x.adicionales || []).map(a => a.nombre).join('|') === clave);
    if (previo) previo.cantidad += cant;
    else items.push(ads.length ? { id: p.id, nombre: p.nombre, precio: unidad, base: p.precio, adicionales: ads, cantidad: cant } : { id: p.id, nombre: p.nombre, precio: p.precio, cantidad: cant });
  }
  return items;
}
app.post('/api/pedidos', conArchivo('comprobante'), h(async (req, res) => {
  limitar('pedido:' + req.ip, 60, 60 * 60e3);
  const negocioId = entero(req.body.negocio_id);
  const tipo = ['recoger', 'mesa', 'regalo'].includes(req.body.tipo) ? req.body.tipo : 'domicilio';
  const esRegalo = tipo === 'regalo';
  const mesa = tipo === 'mesa' ? entero(req.body.mesa) : null;
  const nombre = texto(req.body.nombre, 60), tel = texto(req.body.telefono, 20), notas = texto(req.body.notas, 200);
  const dir = tipo === 'recoger' ? 'Recoge en el local' : tipo === 'mesa' ? 'Mesa ' + mesa : texto(req.body.direccion, 160);
  // En un regalo, nombre/teléfono/dirección son de quien RECIBE; quien lo manda va aparte
  if (nombre.length < 2) err(esRegalo ? 'Escribe el nombre de quien recibe el regalo' : 'Escribe tu nombre');
  if (tipo !== 'mesa' && tel.replace(/\D/g, '').length < 7) err(esRegalo ? 'Escribe el celular de quien recibe el regalo' : 'Escribe tu número de celular');
  if (dir.length < 5) err(esRegalo ? 'Escribe la dirección de quien recibe el regalo' : 'Escribe tu dirección o barrio');
  let regalo = null;
  if (esRegalo) {
    regalo = { de: texto(req.body.de_nombre, 60), tel: texto(req.body.de_telefono, 20), mensaje: texto(req.body.mensaje, 200) };
    if (regalo.de.length < 2) err('Escribe tu nombre (quien envía el regalo)');
    if (regalo.tel.replace(/\D/g, '').length < 7) err('Escribe tu número de celular (quien envía el regalo)');
  }
  const lat = parseFloat(req.body.lat), lng = parseFloat(req.body.lng), precision = parseFloat(req.body.precision) || 0;
  const conUbicacion = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (!esRegalo && !conUbicacion) err('Necesitamos tu ubicación para recibir el pedido. Activa la ubicación y vuelve a intentar.');
  if (req.body.acepta_terminos !== '1') err('Para pedir debes aceptar la política de privacidad y los términos');
  const metodo = tipo === 'mesa' ? 'mesa' : esRegalo ? 'transferencia' : req.body.metodo_pago === 'efectivo' ? 'efectivo' : 'transferencia';   // un regalo siempre va pagado   // en mesa se paga al cerrar la cuenta
  if (metodo === 'transferencia' && !req.file) err('Sube la captura de pantalla de tu pago');
  let pedidos;
  try { pedidos = JSON.parse(req.body.items || '[]'); } catch { err('El pedido llegó dañado. Intenta de nuevo.'); }
  if (!Array.isArray(pedidos) || !pedidos.length || pedidos.length > 50) err('Tu carrito está vacío');

  const nr = await q('SELECT * FROM negocios WHERE id=$1', [negocioId]);
  const n = nr.rows[0];
  if (!n || n.estado !== 'activo') err('Ese negocio ya no está disponible', 404);
  const pueblo = n.pueblo_id && (await q('SELECT * FROM pueblos WHERE id=$1', [n.pueblo_id])).rows[0];
  if (!pueblo) err('Este negocio todavía no está disponible para pedidos');
  // Un regalo se puede enviar desde cualquier lugar (ya va pagado); los demás pedidos solo desde el pueblo
  if (!esRegalo && distanciaKm(lat, lng, pueblo.lat, pueblo.lng) - Math.min(Math.max(precision, 0), 1000) / 1000 > pueblo.radio_km) err('No puedes hacer pedidos desde tu ubicación. ' + n.nombre + ' solo recibe pedidos dentro de ' + pueblo.nombre + '.', 403);
  if (metodo === 'transferencia' && !n.qr_id) err(esRegalo ? n.nombre + ' todavía no recibe transferencias, por eso no puede recibir regalos. Elige otro negocio.' : 'Este negocio solo recibe pago en efectivo por ahora');
  if (tipo === 'recoger' && !n.recoger) err(n.nombre + ' no tiene recogida en el local. Elige domicilio.');
  if (tipo === 'mesa' && (!n.mesas_activo || !(mesa >= 1 && mesa <= n.mesas_cantidad))) err(n.nombre + ' no tiene esa mesa para pedidos. Pídele al mesero que te ayude.');
  if (tipo === 'mesa' && n.lat != null && distanciaKm(lat, lng, n.lat, n.lng) - Math.min(Math.max(precision, 0), 300) / 1000 > 0.3)
    err('Para pedir en mesa debes estar en ' + n.nombre + '. Si ya estás ahí, revisa que la ubicación de tu celular esté activada.', 403);
  if (tipo === 'recoger' && metodo === 'efectivo' && !n.recoger_efectivo) err('Para recoger en ' + n.nombre + ' debes pagar por transferencia.');
  if (!estaAbierto(n.horario)) err(n.nombre + ' no está recibiendo pedidos ahora');

  const items = await armarItems(n, pedidos);
  const masMesa = tipo === 'mesa' && (await q(`SELECT 1 FROM pedidos WHERE negocio_id=$1 AND tipo='mesa' AND mesa=$2 AND NOT cuenta_cerrada AND estado<>'rechazado' LIMIT 1`, [n.id, mesa])).rowCount > 0;
  const dom = esRegalo ? { valor: n.domicilio, km: null } : tipo !== 'domicilio' ? { valor: 0, km: null } : calcularDomicilio(n, lat, lng);
  const total = items.reduce((s, i) => s + i.precio * i.cantidad, 0) + dom.valor;
  let pagaCon = null;
  if (metodo === 'efectivo' && String(req.body.paga_con || '').trim()) {
    pagaCon = entero(req.body.paga_con);
    if (!(pagaCon >= total && pagaCon <= 10000000)) err('El billete con el que pagas debe ser igual o mayor al total ($' + total.toLocaleString('es-CO') + ')');
  }
  if (entero(req.body.total_esperado) !== total) err('Los precios cambiaron mientras pedías. El total ahora es $' + total.toLocaleString('es-CO') + '. Vuelve a abrir el pedido para revisarlo.');

  const cli = await pool.connect();
  try {
    await cli.query('BEGIN');
    const compId = metodo === 'transferencia' ? await guardarImagen(req.file, true, (t, p) => cli.query(t, p)) : null;
    let codigo;
    for (let i = 0; i < 6; i++) {
      codigo = nuevoCodigo();
      const ex = await cli.query('SELECT 1 FROM pedidos WHERE codigo=$1', [codigo]);
      if (!ex.rows.length) break;
    }
    const clave = crypto.randomBytes(12).toString('hex');   // solo el celular que hizo el pedido la tiene: con ella puede cancelarlo
    await cli.query(`INSERT INTO pedidos (codigo, negocio_id, cliente_nombre, cliente_tel, cliente_dir, notas, items, domicilio, total, comprobante_id, metodo_pago, paga_con, estado, cliente_lat, cliente_lng, distancia_km, terminos_at, tipo, mesa, regalo, clave_cliente)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now(), $17, $18, $19, $20)`,
      [codigo, n.id, nombre, tel, dir, notas, JSON.stringify(items), dom.valor, total, compId, metodo, pagaCon, metodo === 'transferencia' ? 'por_verificar' : 'pendiente', conUbicacion ? lat : null, conUbicacion ? lng : null, dom.km, tipo, mesa, regalo && JSON.stringify(regalo), clave]);
    await cli.query('COMMIT');
    res.json({ codigo, clave });
    enviarPush(n.id, { titulo: esRegalo ? '🎁 Has recibido un regalo para entregar' : tipo === 'mesa' ? (masMesa ? `🍽️ La mesa ${mesa} pidió algo más` : `🍽️ Mesa ${mesa}: has recibido un pedido nuevo`) : tipo === 'recoger' ? '🏪 Has recibido un pedido nuevo para recoger' : '🛵 Has recibido un pedido nuevo', cuerpo: `${esRegalo ? 'Para ' + nombre + ', de ' + regalo.de : nombre} · $${total.toLocaleString('es-CO')} · ${tipo === 'mesa' ? 'Se cobra al cerrar la mesa' : metodo === 'efectivo' ? 'Efectivo' : 'Transferencia'}`, tag: 'pedido-' + codigo, url: '/?panel=pedidos' });
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; }
  finally { cli.release(); }
}));

app.get('/api/pedidos/:codigo', h(async (req, res) => {
  limitar('seguir:' + req.ip, 3000, 60 * 60e3);
  const codigo = texto(req.params.codigo, 10).toUpperCase();
  const r = await q(`SELECT p.*, n.nombre AS negocio, n.whatsapp, n.enlace AS negocio_enlace, n.mesas_activo, n.mesas_cantidad, n.direccion AS negocio_dir, n.lat AS negocio_lat, n.lng AS negocio_lng FROM pedidos p JOIN negocios n ON n.id=p.negocio_id WHERE p.codigo=$1`, [codigo]);
  const p = r.rows[0];
  if (!p) err('No encontramos un pedido con ese código. Revisa que esté bien escrito.', 404);
  res.json({ codigo: p.codigo, negocio: p.negocio, whatsapp: p.whatsapp, estado: p.estado, creado: p.creado,
    items: p.items.map(i => ({ nombre: i.nombre, precio: i.precio, cantidad: i.cantidad, adicionales: i.adicionales || [] })), domicilio: p.domicilio, distancia_km: p.distancia_km, total: p.total, motivo: p.motivo, metodo_pago: p.metodo_pago, paga_con: p.paga_con,
    eta_min: p.eta_min, en_camino_at: p.en_camino_at, actualizado: p.actualizado, tipo: p.tipo,
    local: p.tipo === 'recoger' ? { direccion: p.negocio_dir, lat: p.negocio_lat, lng: p.negocio_lng } : null,
    mesa: p.mesa, cuenta_cerrada: p.cuenta_cerrada, cancelado: p.cancelado_cliente,
    regalo: p.tipo === 'regalo' && p.regalo ? { para: p.cliente_nombre, de: p.regalo.de, mensaje: p.regalo.mensaje } : null,
    enlace: p.negocio_enlace, mesa_abierta: p.tipo === 'mesa' && !p.cuenta_cerrada && p.mesas_activo && p.mesa <= p.mesas_cantidad,
    cuenta_mesa: p.tipo === 'mesa' && !p.cuenta_cerrada ? (await q(`SELECT COALESCE(SUM(total),0)::int AS t, count(*)::int AS n, COALESCE(json_agg(items ORDER BY creado), '[]') AS items FROM pedidos
      WHERE negocio_id=$1 AND tipo='mesa' AND mesa=$2 AND NOT cuenta_cerrada AND estado<>'rechazado'`, [p.negocio_id, p.mesa])).rows[0] : null });
}));
// El cliente cancela su pedido mientras el negocio todavía no lo ha aceptado
app.post('/api/pedidos/:codigo/cancelar', h(async (req, res) => {
  limitar('cancelar:' + req.ip, 30, 60 * 60e3);
  const codigo = texto(req.params.codigo, 10).toUpperCase(), clave = texto((req.body || {}).clave, 40), motivo = texto((req.body || {}).motivo, 120);
  const p = (await q('SELECT p.id, p.estado, p.clave_cliente, p.negocio_id, p.cliente_nombre, p.metodo_pago, p.tipo, p.total, p.cancelado_cliente FROM pedidos p WHERE p.codigo=$1', [codigo])).rows[0];
  if (!p) err('No encontramos ese pedido', 404);
  if (!p.clave_cliente || !clave || clave.length !== p.clave_cliente.length || !crypto.timingSafeEqual(Buffer.from(clave), Buffer.from(p.clave_cliente)))
    err('Este pedido solo se puede cancelar desde el celular con el que se hizo. Escríbele al negocio por WhatsApp.', 403);
  if (p.cancelado_cliente) return res.json({ ok: true });
  const r = await q(`UPDATE pedidos SET estado='rechazado', cancelado_cliente=true, motivo=$2, actualizado=now()
      WHERE id=$1 AND estado IN ('pendiente','por_verificar') RETURNING id`, [p.id, 'Cancelado por el cliente' + (motivo ? ': ' + motivo : '')]);
  if (!r.rowCount) err(p.estado === 'rechazado' ? 'Este pedido ya no está activo.' : 'El negocio ya aceptó tu pedido y lo está preparando, por eso ya no se puede cancelar aquí. Si lo necesitas, escríbele por WhatsApp.');
  res.json({ ok: true });
  enviarPush(p.negocio_id, { titulo: '❌ Un cliente canceló su pedido', tag: 'cancelado-' + codigo, url: '/?panel=pedidos',
    cuerpo: `${p.cliente_nombre} canceló el pedido ${codigo} ($${p.total.toLocaleString('es-CO')}).${p.metodo_pago === 'transferencia' ? ' Si ya te llegó la transferencia, devuélvesela.' : ' No lo prepares.'}` }).catch(() => {});
}));
// El cliente pide que le avisemos los cambios de su pedido
app.post('/api/pedidos/:codigo/push', h(async (req, res) => {
  limitar('pushcli:' + req.ip, 60, 60 * 60e3);
  const codigo = texto(req.params.codigo, 10).toUpperCase(), sub = req.body && req.body.suscripcion;
  const endpoint = sub && String(sub.endpoint || ''), k = (sub && sub.keys) || {};
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !k.p256dh || !k.auth) err('Suscripción no válida');
  const r = await q('SELECT id FROM pedidos WHERE codigo=$1', [codigo]);
  if (!r.rows[0]) err('No encontramos ese pedido', 404);
  await q(`INSERT INTO push_clientes (pedido_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
    ON CONFLICT (pedido_id, endpoint) DO UPDATE SET p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth`,
    [r.rows[0].id, endpoint, String(k.p256dh).slice(0, 200), String(k.auth).slice(0, 100)]);
  res.json({ ok: true });
}));

app.post('/api/pedidos/:codigo/comprobante', conArchivo('comprobante'), h(async (req, res) => {
  limitar('recomp:' + req.ip, 20, 60 * 60e3);
  const codigo = texto(req.params.codigo, 10).toUpperCase();
  if (!req.file) err('Sube la captura de tu pago');
  const r = await q('SELECT id, estado, comprobante_id, metodo_pago, cancelado_cliente FROM pedidos WHERE codigo=$1', [codigo]);
  const p = r.rows[0];
  if (!p) err('No encontramos ese pedido', 404);
  if (p.estado !== 'rechazado' || p.metodo_pago !== 'transferencia' || p.cancelado_cliente) err('Este pedido no está esperando otro comprobante');
  const nuevo = await guardarImagen(req.file, true);
  await q(`UPDATE pedidos SET comprobante_id=$1, estado='por_verificar', motivo=NULL, actualizado=now() WHERE id=$2`, [nuevo, p.id]);
  q('SELECT negocio_id FROM pedidos WHERE id=$1', [p.id]).then(x => enviarPush(x.rows[0].negocio_id,
    { titulo: '🧾 Nuevo comprobante', cuerpo: `El cliente del pedido ${codigo} envió otra captura de pago`, tag: 'pedido-' + codigo, url: '/?panel=pedidos' })).catch(() => {});
  await borrarImagen(p.comprobante_id);
  res.json({ ok: true });
}));

// ---------- admin ----------
app.get('/api/admin/negocios', soloAdmin, h(async (req, res) => {
  const r = await q(`SELECT n.id, n.nombre, n.usuario, n.categoria, n.whatsapp, n.enlace, (n.qr_id IS NOT NULL) AS tiene_qr,
      n.pueblo_id, (SELECT nombre FROM pueblos WHERE id=n.pueblo_id) AS pueblo, (n.lat IS NOT NULL) AS tiene_ubicacion, n.lat, n.lng,
      n.estado, n.dueno, n.pueblo_solicitado, n.motivo_rechazo, n.registrado_at,
      (SELECT count(*)::int FROM productos p WHERE p.negocio_id=n.id) AS productos,
      (SELECT count(*)::int FROM pedidos o WHERE o.negocio_id=n.id) AS pedidos
    FROM negocios n ORDER BY n.nombre`);
  res.json(r.rows);
}));

app.post('/api/admin/negocios', soloAdmin, conArchivo('img'), h(async (req, res) => {
  const nombre = texto(req.body.nombre, 80), usuario = texto(req.body.usuario, 40).toLowerCase(), clave = String(req.body.clave || '');
  const whatsapp = normalizarWhats(req.body.whatsapp);
  if (nombre.length < 2) err('Escribe el nombre del negocio');
  if (!/^[a-z0-9._-]{3,40}$/.test(usuario)) err('El usuario debe tener mínimo 3 letras o números, sin espacios');
  if (usuario === ADMIN_USER) err('Ese usuario está reservado');
  if (clave.length < 6) err('La clave debe tener mínimo 6 caracteres');
  if (whatsapp.length < 10) err('Escribe un WhatsApp válido');
  const categoria = await categoriaValida(req.body.categoria);
  const ex = await q('SELECT 1 FROM negocios WHERE usuario=$1', [usuario]);
  if (ex.rows.length) err('Ya existe un negocio con ese usuario');
  const puebloId = await puebloValido(req.body.pueblo_id);
  const imgId = await guardarImagen(req.file);
  const r = await q(`INSERT INTO negocios (nombre, usuario, clave_hash, whatsapp, categoria, img_id, enlace, pueblo_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [nombre, usuario, hashClave(clave), whatsapp, categoria, imgId, await enlaceLibre(nombre), puebloId]);
  res.json({ id: r.rows[0].id });
}));

// Pueblo elegido por el admin: vacío = se asigna cuando el negocio guarde su ubicación
async function puebloValido(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const r = await q('SELECT id FROM pueblos WHERE id=$1', [entero(v)]);
  if (!r.rows[0]) err('Ese pueblo no existe');
  return r.rows[0].id;
}
function datosNegocioValidos(b) {
  const nombre = texto(b.nombre, 80), whatsapp = normalizarWhats(b.whatsapp);
  if (nombre.length < 2) err('Escribe el nombre del negocio');
  if (whatsapp.length < 10) err('Escribe un WhatsApp válido');
  return { nombre, whatsapp };
}
app.put('/api/admin/negocios/:id', soloAdmin, h(async (req, res) => {
  const id = entero(req.params.id), b = req.body || {};
  const { nombre, whatsapp } = datosNegocioValidos(b), categoria = await categoriaValida(b.categoria);
  const usuario = texto(b.usuario, 40).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(usuario)) err('El usuario debe tener mínimo 3 letras o números, sin espacios');
  if (usuario === ADMIN_USER) err('Ese usuario está reservado');
  const ex = await q('SELECT 1 FROM negocios WHERE usuario=$1 AND id<>$2', [usuario, id]);
  if (ex.rows.length) err('Ya existe otro negocio con ese usuario');
  const puebloId = b.pueblo_id === undefined ? undefined : await puebloValido(b.pueblo_id);
  const r = puebloId === undefined
    ? await q('UPDATE negocios SET nombre=$1, usuario=$2, whatsapp=$3, categoria=$4 WHERE id=$5', [nombre, usuario, whatsapp, categoria, id])
    : await q('UPDATE negocios SET nombre=$1, usuario=$2, whatsapp=$3, categoria=$4, pueblo_id=$6 WHERE id=$5', [nombre, usuario, whatsapp, categoria, id, puebloId]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  res.json({ ok: true });
}));
app.post('/api/admin/negocios/:id/aprobar', soloAdmin, h(async (req, res) => {
  const id = entero(req.params.id), puebloId = await puebloValido((req.body || {}).pueblo_id);
  const r = await q(`UPDATE negocios SET estado='activo', motivo_rechazo=NULL, pueblo_id=COALESCE($2, pueblo_id) WHERE id=$1 RETURNING nombre`, [id, puebloId]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  enviarPush(id, { titulo: '✅ ¡Tu negocio fue aprobado!', cuerpo: r.rows[0].nombre + ' ya puede recibir pedidos en PideYa.', tag: 'aprobado', url: '/?panel=pedidos' });
  res.json({ ok: true });
}));
app.post('/api/admin/negocios/:id/rechazar', soloAdmin, h(async (req, res) => {
  const id = entero(req.params.id), motivo = texto((req.body || {}).motivo, 200);
  const r = await q(`UPDATE negocios SET estado='rechazado', motivo_rechazo=$2 WHERE id=$1`, [id, motivo || null]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  await q('DELETE FROM sesiones WHERE negocio_id=$1', [id]);
  res.json({ ok: true });
}));
app.post('/api/admin/negocios/:id/clave', soloAdmin, h(async (req, res) => {
  const id = entero(req.params.id), nueva = String((req.body && req.body.clave) || '');
  if (nueva.length < 6) err('La clave debe tener mínimo 6 caracteres');
  const r = await q('UPDATE negocios SET clave_hash=$1 WHERE id=$2', [hashClave(nueva), id]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  await q('DELETE FROM sesiones WHERE negocio_id=$1', [id]);   // se cierra la sesión en todos sus celulares
  res.json({ ok: true });
}));
app.get('/api/categorias', h(async (req, res) => {
  const r = await q(`SELECT c.id, c.nombre, (SELECT count(*)::int FROM negocios n WHERE n.categoria=c.nombre) AS negocios
    FROM categorias c ORDER BY c.orden, c.nombre`);
  res.json(r.rows);
}));
app.post('/api/admin/categorias', soloAdmin, h(async (req, res) => {
  let c = texto(req.body && req.body.nombre, 40);
  if (c.length < 3) err('Escribe el nombre de la categoría');
  c = c.charAt(0).toUpperCase() + c.slice(1);
  const ex = await q('SELECT 1 FROM categorias WHERE lower(nombre)=lower($1)', [c]);
  if (ex.rows.length) err('Esa categoría ya existe');
  await q('INSERT INTO categorias (nombre, orden) VALUES ($1, (SELECT COALESCE(max(orden),0)+1 FROM categorias))', [c]);
  res.json({ ok: true });
}));
app.delete('/api/admin/categorias/:id', soloAdmin, h(async (req, res) => {
  const r = await q('SELECT nombre FROM categorias WHERE id=$1', [entero(req.params.id)]);
  if (!r.rows[0]) err('Esa categoría no existe', 404);
  const uso = await q('SELECT count(*)::int AS n FROM negocios WHERE categoria=$1', [r.rows[0].nombre]);
  if (uso.rows[0].n) err(`No se puede borrar: la usan ${uso.rows[0].n} negocio(s). Cámbiales la categoría primero.`);
  await q('DELETE FROM categorias WHERE id=$1', [entero(req.params.id)]);
  res.json({ ok: true });
}));
// Renombrar una categoría de negocio (actualiza los negocios que la usan)
app.put('/api/admin/categorias/:id', soloAdmin, h(async (req, res) => {
  let c = texto(req.body && req.body.nombre, 40); if (c.length < 3) err('Escribe el nombre de la categoría');
  c = c.charAt(0).toUpperCase() + c.slice(1);
  const r = await q('SELECT nombre FROM categorias WHERE id=$1', [entero(req.params.id)]);
  if (!r.rows[0]) err('Esa categoría no existe', 404);
  const ex = await q('SELECT 1 FROM categorias WHERE lower(nombre)=lower($1) AND id<>$2', [c, entero(req.params.id)]);
  if (ex.rows.length) err('Ya existe una categoría con ese nombre');
  await q('UPDATE categorias SET nombre=$1 WHERE id=$2', [c, entero(req.params.id)]);
  await q('UPDATE negocios SET categoria=$1 WHERE categoria=$2', [c, r.rows[0].nombre]);
  res.json({ ok: true });
}));
// Categorías de productos (secciones del menú)
app.get('/api/categorias-producto', h(async (req, res) => {
  const r = await q(`SELECT c.id, c.nombre, (SELECT count(*)::int FROM productos p WHERE p.seccion=c.nombre) AS productos
    FROM categorias_producto c ORDER BY c.orden, c.nombre`);
  res.json(r.rows);
}));
app.post('/api/admin/categorias-producto', soloAdmin, h(async (req, res) => {
  let c = texto(req.body && req.body.nombre, 40);
  if (c.length < 3) err('Escribe el nombre de la categoría');
  c = c.charAt(0).toUpperCase() + c.slice(1);
  const ex = await q('SELECT 1 FROM categorias_producto WHERE lower(nombre)=lower($1)', [c]);
  if (ex.rows.length) err('Esa categoría ya existe');
  await q('INSERT INTO categorias_producto (nombre, orden) VALUES ($1, (SELECT COALESCE(max(orden),0)+1 FROM categorias_producto))', [c]);
  res.json({ ok: true });
}));
app.put('/api/admin/categorias-producto/:id', soloAdmin, h(async (req, res) => {
  let c = texto(req.body && req.body.nombre, 40); if (c.length < 3) err('Escribe el nombre de la categoría');
  c = c.charAt(0).toUpperCase() + c.slice(1);
  const r = await q('SELECT nombre FROM categorias_producto WHERE id=$1', [entero(req.params.id)]);
  if (!r.rows[0]) err('Esa categoría no existe', 404);
  const ex = await q('SELECT 1 FROM categorias_producto WHERE lower(nombre)=lower($1) AND id<>$2', [c, entero(req.params.id)]);
  if (ex.rows.length) err('Ya existe una categoría con ese nombre');
  await q('UPDATE categorias_producto SET nombre=$1 WHERE id=$2', [c, entero(req.params.id)]);
  await q('UPDATE productos SET seccion=$1 WHERE seccion=$2', [c, r.rows[0].nombre]);
  res.json({ ok: true });
}));
app.delete('/api/admin/categorias-producto/:id', soloAdmin, h(async (req, res) => {
  const r = await q('SELECT nombre FROM categorias_producto WHERE id=$1', [entero(req.params.id)]);
  if (!r.rows[0]) err('Esa categoría no existe', 404);
  const uso = await q('SELECT count(*)::int AS n FROM productos WHERE seccion=$1', [r.rows[0].nombre]);
  if (uso.rows[0].n) err(`No se puede borrar: la usan ${uso.rows[0].n} producto(s). Cámbiales la categoría primero.`);
  await q('DELETE FROM categorias_producto WHERE id=$1', [entero(req.params.id)]);
  res.json({ ok: true });
}));
// El admin asigna (o cambia) el pueblo de un negocio
app.put('/api/admin/negocios/:id/pueblo', soloAdmin, h(async (req, res) => {
  const puebloId = await puebloValido((req.body || {}).pueblo_id);
  if (!puebloId) err('Elige el pueblo');
  const r = await q('UPDATE negocios SET pueblo_id=$1 WHERE id=$2', [puebloId, entero(req.params.id)]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  res.json({ ok: true });
}));
// El admin crea un pueblo con centro en la ubicación de un negocio (cuando el pueblo no existe todavía)
app.post('/api/admin/pueblos', soloAdmin, h(async (req, res) => {
  const b = req.body || {}, nombre = texto(b.nombre, 60), dep = texto(b.departamento, 60);
  if (nombre.length < 3) err('Escribe el nombre del pueblo');
  const n = (await q('SELECT lat, lng FROM negocios WHERE id=$1', [entero(b.negocio_id)])).rows[0];
  if (!n) err('Ese negocio no existe', 404);
  if (n.lat == null) err('Ese negocio todavía no tiene ubicación. Pídele que la guarde desde su panel (pestaña Negocio) estando en el local.');
  const todos = await q('SELECT * FROM pueblos');
  if (todos.rows.find(x => sinTildes(x.nombre) === sinTildes(nombre) && distanciaKm(n.lat, n.lng, x.lat, x.lng) <= 30)) err('Ya existe un pueblo con ese nombre cerca. Elígelo de la lista.');
  const c = await centroDelPueblo(nombre, dep, n.lat, n.lng);
  const r = await q('INSERT INTO pueblos (nombre, departamento, lat, lng, radio_km) VALUES ($1,$2,$3,$4,5) RETURNING *', [nombre, dep, c.lat, c.lng]);
  res.json(puebloPublico(r.rows[0]));
}));
// Pueblos: el admin los puede renombrar, ajustar el radio o borrar (si no tienen negocios)
app.put('/api/admin/pueblos/:id', soloAdmin, h(async (req, res) => {
  const b = req.body || {}, nombre = texto(b.nombre, 60), dep = texto(b.departamento, 60), radio = parseFloat(b.radio_km);
  if (nombre.length < 3) err('Escribe el nombre del pueblo');
  if (!(radio >= 1 && radio <= 40)) err('El radio debe estar entre 1 y 40 km');
  const r = await q('UPDATE pueblos SET nombre=$1, departamento=$2, radio_km=$3 WHERE id=$4', [nombre, dep, radio, entero(req.params.id)]);
  if (!r.rowCount) err('Ese pueblo no existe', 404);
  if (b.centro_negocio_id) {
    const n = (await q('SELECT lat, lng FROM negocios WHERE id=$1 AND lat IS NOT NULL', [entero(b.centro_negocio_id)])).rows[0];
    if (!n) err('Ese negocio no tiene ubicación guardada');
    await q('UPDATE pueblos SET lat=$1, lng=$2 WHERE id=$3', [n.lat, n.lng, entero(req.params.id)]);
  }
  res.json({ ok: true });
}));
app.delete('/api/admin/pueblos/:id', soloAdmin, h(async (req, res) => {
  const uso = await q('SELECT count(*)::int AS n FROM negocios WHERE pueblo_id=$1', [entero(req.params.id)]);
  if (uso.rows[0].n) err(`No se puede borrar: tiene ${uso.rows[0].n} negocio(s).`);
  await q('DELETE FROM pueblos WHERE id=$1', [entero(req.params.id)]);
  res.json({ ok: true });
}));
// Estadísticas generales. Un cliente es un número de celular (últimos 10 dígitos).
app.get('/api/admin/estadisticas', soloAdmin, h(async (req, res) => {
  const { desde, hasta } = rangoFechas(req);
  const TEL = `right(regexp_replace(p.cliente_tel, '\\D', '', 'g'), 10)`;
  const pid = entero(req.query.pueblo), FP = pid > 0 ? ` AND p.negocio_id IN (SELECT id FROM negocios WHERE pueblo_id=${pid})` : '';
  const W = `${FECHA_P} BETWEEN $1 AND $2${FP}`, args = [desde, hasta];
  const PRIMERO = `(SELECT ${TEL} AS tel, min(${FECHA_P}) AS primero FROM pedidos p WHERE true${FP} GROUP BY 1)`;
  const FV = pid > 0 ? ` AND v.pueblo_id=${pid}` : '';
  const [r, nuevos, negs, dias, vis, visDias, visNeg] = await Promise.all([
    q(`SELECT count(*)::int AS recibidos, count(*) FILTER (WHERE ${INGRESO})::int AS pedidos,
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO}),0)::int AS ventas,
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO} AND metodo_pago='efectivo'),0)::int AS efectivo,
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO} AND metodo_pago='transferencia'),0)::int AS transferencia,
        COALESCE(SUM(domicilio) FILTER (WHERE ${INGRESO}),0)::int AS domicilios,
        count(*) FILTER (WHERE estado='rechazado')::int AS rechazados,
        count(*) FILTER (WHERE estado IN ('pendiente','por_verificar','confirmado','en_camino'))::int AS en_curso,
        count(DISTINCT ${TEL})::int AS clientes
      FROM pedidos p WHERE ${W}`, args),
    q(`SELECT count(*)::int AS n FROM ${PRIMERO} x WHERE x.primero BETWEEN $1 AND $2`, args),
    q(`SELECT n.id, n.nombre, n.categoria,
        count(p.id) FILTER (WHERE ${W})::int AS recibidos,
        count(p.id) FILTER (WHERE ${W} AND ${INGRESO})::int AS pedidos,
        COALESCE(SUM(p.total) FILTER (WHERE ${W} AND ${INGRESO}),0)::int AS ventas,
        COALESCE(SUM(p.total) FILTER (WHERE ${W} AND ${INGRESO} AND p.metodo_pago='efectivo'),0)::int AS efectivo,
        COALESCE(SUM(p.total) FILTER (WHERE ${W} AND ${INGRESO} AND p.metodo_pago='transferencia'),0)::int AS transferencia
      FROM negocios n LEFT JOIN pedidos p ON p.negocio_id=n.id ${pid > 0 ? 'WHERE n.pueblo_id=' + pid : ''} GROUP BY n.id ORDER BY ventas DESC, recibidos DESC, n.nombre`, args),
    q(`SELECT to_char(${FECHA_P}, 'YYYY-MM-DD') AS fecha, count(*)::int AS recibidos,
        count(*) FILTER (WHERE ${INGRESO})::int AS pedidos, COALESCE(SUM(total) FILTER (WHERE ${INGRESO}),0)::int AS ventas,
        count(DISTINCT ${TEL}) FILTER (WHERE (${TEL}, ${FECHA_P}) IN (SELECT tel, primero FROM ${PRIMERO} y))::int AS nuevos
      FROM pedidos p WHERE ${W} GROUP BY 1 ORDER BY 1 DESC LIMIT 120`, args),
    q(`SELECT count(DISTINCT v.visitante)::int AS visitantes, COALESCE(SUM(v.vistas),0)::int AS vistas,
        count(DISTINCT v.visitante) FILTER (WHERE (SELECT min(w.dia) FROM visitas w WHERE w.visitante=v.visitante) >= $1)::int AS nuevos
      FROM visitas v WHERE v.dia BETWEEN $1 AND $2${FV}`, args),
    q(`SELECT to_char(v.dia, 'YYYY-MM-DD') AS fecha, count(*)::int AS visitantes, SUM(v.vistas)::int AS vistas
      FROM visitas v WHERE v.dia BETWEEN $1 AND $2${FV} GROUP BY 1 ORDER BY 1 DESC LIMIT 120`, args),
    q(`SELECT vn.negocio_id AS id, count(DISTINCT vn.visitante)::int AS visitantes FROM visitas_negocio vn
      ${pid > 0 ? 'JOIN negocios n ON n.id=vn.negocio_id AND n.pueblo_id=' + pid : ''} WHERE vn.dia BETWEEN $1 AND $2 GROUP BY 1`, args)
  ]);
  const x = r.rows[0], vx = vis.rows[0];
  const negocios = negs.rows.map(n => ({ ...n, visitantes: (visNeg.rows.find(v => v.id === n.id) || {}).visitantes || 0 }));
  res.json({ desde, hasta, ...x, ticket: x.pedidos ? Math.round(x.ventas / x.pedidos) : 0, clientes_nuevos: nuevos.rows[0].n, negocios, dias: dias.rows,
    visitas: { visitantes: vx.visitantes, vistas: vx.vistas, nuevos: vx.nuevos, dias: visDias.rows } });
}));
// Datos del responsable para la política de privacidad
const LEGAL_CLAVES = ['resp_nombre', 'resp_documento', 'resp_correo', 'resp_whatsapp', 'resp_direccion'];
app.get('/api/legal', h(async (req, res) => {
  const r = await q('SELECT clave, valor FROM ajustes_app WHERE clave = ANY($1)', [LEGAL_CLAVES]);
  res.json(Object.fromEntries(LEGAL_CLAVES.map(k => [k, (r.rows.find(x => x.clave === k) || {}).valor || ''])));
}));
app.put('/api/admin/legal', soloAdmin, h(async (req, res) => {
  const b = req.body || {};
  if (b.resp_correo && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.resp_correo).trim())) err('Escribe un correo válido');
  for (const k of LEGAL_CLAVES) {
    const v = texto(b[k], 120);
    if (v) await q('INSERT INTO ajustes_app (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor', [k, v]);
    else await q('DELETE FROM ajustes_app WHERE clave=$1', [k]);
  }
  res.json({ ok: true });
}));

app.delete('/api/admin/negocios/:id', soloAdmin, h(async (req, res) => {
  const id = entero(req.params.id);
  const imgs = await q(`SELECT img_id AS i FROM negocios WHERE id=$1 UNION ALL SELECT qr_id FROM negocios WHERE id=$1
    UNION ALL SELECT img_id FROM productos WHERE negocio_id=$1 UNION ALL SELECT comprobante_id FROM pedidos WHERE negocio_id=$1`, [id]);
  const r = await q('DELETE FROM negocios WHERE id=$1', [id]);
  if (!r.rowCount) err('Ese negocio no existe', 404);
  const ids = imgs.rows.map(x => x.i).filter(Boolean);
  if (ids.length) await q('DELETE FROM imagenes WHERE id = ANY($1::int[])', [ids]);
  res.json({ ok: true });
}));

// ---------- panel del negocio ----------
app.get('/api/mi-negocio', soloNegocio, h(async (req, res) => {
  const [nr, pr, or] = await Promise.all([
    q('SELECT * FROM negocios WHERE id=$1', [req.negocioId]),
    q('SELECT * FROM productos WHERE negocio_id=$1 ORDER BY seccion, id', [req.negocioId]),
    q(`SELECT * FROM pedidos WHERE negocio_id=$1 AND (estado IN ('pendiente','por_verificar','confirmado','en_camino','rechazado') OR creado > now() - interval '7 days')
       ORDER BY id DESC LIMIT 150`, [req.negocioId])
  ]);
  const n = nr.rows[0];
  if (!n) err('Tu negocio ya no existe', 401);
  res.json({
    id: n.id, nombre: n.nombre, usuario: n.usuario, whatsapp: n.whatsapp, categoria: n.categoria, enlace: n.enlace, estado: n.estado,
    pueblo: n.pueblo_id ? puebloPublico((await q('SELECT * FROM pueblos WHERE id=$1', [n.pueblo_id])).rows[0]) : null,
    horario: Object.assign({}, HORARIO_DEFECTO, n.horario), domicilio: n.domicilio, por_km: n.por_km, lat: n.lat, lng: n.lng, img: urlImg(n.img_id), qr: urlImg(n.qr_id),
    recoger: n.recoger, recoger_efectivo: n.recoger_efectivo, direccion: n.direccion, mesas: n.mesas_activo ? n.mesas_cantidad : 0, mesas_activo: n.mesas_activo, mesas_cantidad: n.mesas_cantidad,
    productos: pr.rows.map(productoPublico),
    pedidos: or.rows.map(o => ({ id: o.id, codigo: o.codigo, estado: o.estado, creado: o.creado, cliente_nombre: o.cliente_nombre,
      cliente_tel: o.cliente_tel, cliente_dir: o.cliente_dir, notas: o.notas, items: o.items, domicilio: o.domicilio, total: o.total,
      motivo: o.motivo, tiene_comprobante: !!o.comprobante_id, metodo_pago: o.metodo_pago, paga_con: o.paga_con, tipo: o.tipo, mesa: o.mesa, cuenta_cerrada: o.cuenta_cerrada, lat: o.cliente_lat, lng: o.cliente_lng, distancia_km: o.distancia_km, eta_min: o.eta_min, en_camino_at: o.en_camino_at, regalo: o.regalo, cancelado: o.cancelado_cliente }))
  });
}));

app.put('/api/mi-negocio/ajustes', soloNegocio, h(async (req, res) => {
  const b = req.body || {};
  const r = await q('SELECT horario, domicilio, por_km, lat, lng, recoger, recoger_efectivo, direccion FROM negocios WHERE id=$1', [req.negocioId]);
  const hor = Object.assign({}, HORARIO_DEFECTO, r.rows[0].horario);
  let { domicilio, por_km: porKm, lat, lng, recoger, recoger_efectivo: recogerEf, direccion } = r.rows[0];
  if ('recoger' in b) recoger = !!b.recoger;
  if ('mesas_activo' in b || 'mesas_cantidad' in b) {
    const cant = entero(b.mesas_cantidad);
    if (b.mesas_activo && !(cant >= 1 && cant <= 100)) err('Escribe cuántas mesas tienes (de 1 a 100)');
    await q('UPDATE negocios SET mesas_activo=$1, mesas_cantidad=$2 WHERE id=$3', [!!b.mesas_activo, cant >= 1 && cant <= 100 ? cant : 0, req.negocioId]);
  }
  if ('recoger_efectivo' in b) recogerEf = !!b.recoger_efectivo;
  if (b.direccion !== undefined) direccion = texto(b.direccion, 120);
  if (recoger && direccion.length < 4) err('Escribe la dirección del local para que los clientes sepan dónde recoger');
  const hora = /^([01]\d|2[0-3]):[0-5]\d$/;
  if ('pausado' in b) hor.pausado = !!b.pausado;
  if ('siempre' in b) hor.siempre = !!b.siempre;
  if (b.abre !== undefined) { if (!hora.test(b.abre)) err('Hora de apertura no válida'); hor.abre = b.abre; }
  if (b.cierra !== undefined) { if (!hora.test(b.cierra)) err('Hora de cierre no válida'); hor.cierra = b.cierra; }
  if (b.dias !== undefined) {
    if (!Array.isArray(b.dias)) err('Días no válidos');
    hor.dias = [...new Set(b.dias.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  }
  if ('por_dia' in b) hor.por_dia = !!b.por_dia;
  if (b.semana !== undefined) {
    if (!Array.isArray(b.semana) || b.semana.length !== 7) err('Horario por días no válido');
    const NOM = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    hor.semana = b.semana.map((f, d) => {
      if (!f) return null;
      if (!hora.test(f.abre) || !hora.test(f.cierra)) err('Revisa las horas del ' + NOM[d]);
      if (f.abre === f.cierra) err('El ' + NOM[d] + ' la hora de apertura y de cierre no pueden ser iguales');
      return { abre: f.abre, cierra: f.cierra };
    });
  }
  if (hor.por_dia) {
    if (!Array.isArray(hor.semana) || !hor.semana.some(Boolean)) err('Marca al menos un día en que atiendes');
    hor.dias = hor.semana.map((f, d) => f ? d : -1).filter(d => d >= 0);   // se guarda también por compatibilidad
  } else if (!hor.siempre && hor.abre === hor.cierra) err('La hora de apertura y de cierre no pueden ser iguales');
  if (b.domicilio !== undefined) {
    const d = entero(b.domicilio);
    if (String(b.domicilio).trim() === '') domicilio = 0;
    else if (!(d >= 0 && d <= 200000)) err('Valor de domicilio no válido');
    else domicilio = d;
  }
  if (b.por_km !== undefined) {
    const k = entero(b.por_km);
    if (String(b.por_km).trim() === '') porKm = 0;
    else if (!(k >= 0 && k <= 50000)) err('Valor por kilómetro no válido');
    else porKm = k;
  }
  if (b.lat !== undefined || b.lng !== undefined) {
    if (b.lat === null) { lat = null; lng = null; }
    else {
      const la = parseFloat(b.lat), lo = parseFloat(b.lng);
      if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) err('Ubicación no válida');
      lat = la; lng = lo;
    }
  }
  await q('UPDATE negocios SET horario=$1, domicilio=$2, por_km=$3, lat=$4, lng=$5, recoger=$7, recoger_efectivo=$8, direccion=$9 WHERE id=$6',
    [JSON.stringify(hor), domicilio, porKm, lat, lng, req.negocioId, recoger, recogerEf, direccion]);
  res.json({ ok: true });
}));

async function cambiarImagenNegocio(req, res, columna) {
  if (!req.file) err('Elige una imagen');
  const nuevo = await guardarImagen(req.file);
  const r = await q(`UPDATE negocios n SET ${columna}=$1 FROM negocios v WHERE n.id=v.id AND n.id=$2 RETURNING v.${columna} AS viejo`, [nuevo, req.negocioId]);
  await borrarImagen(r.rows[0] && r.rows[0].viejo);
  res.json({ ok: true, url: urlImg(nuevo) });
}
app.post('/api/mi-negocio/qr', soloNegocio, conArchivo('img'), h((req, res) => cambiarImagenNegocio(req, res, 'qr_id')));
app.post('/api/mi-negocio/foto', soloNegocio, conArchivo('img'), h((req, res) => cambiarImagenNegocio(req, res, 'img_id')));

app.get('/api/mi-negocio/pedidos/:id/comprobante', soloNegocio, h(async (req, res) => {
  const r = await q(`SELECT i.mime, i.datos FROM pedidos p JOIN imagenes i ON i.id=p.comprobante_id WHERE p.id=$1 AND p.negocio_id=$2`, [entero(req.params.id), req.negocioId]);
  if (!r.rows[0]) err('No se encontró el comprobante', 404);
  res.set('Content-Type', r.rows[0].mime).set('Cache-Control', 'private, no-store').send(r.rows[0].datos);
}));

const TRANSICIONES = { pendiente: ['confirmado', 'rechazado'], por_verificar: ['confirmado', 'rechazado'], confirmado: ['en_camino', 'entregado'], en_camino: ['entregado'], rechazado: [], entregado: [] };
// El negocio (mesero) toma el pedido de una mesa desde su panel: entra directo a preparación
app.post('/api/mi-negocio/pedidos-mesa', soloNegocio, h(async (req, res) => {
  const b = req.body || {}, mesa = entero(b.mesa), notas = texto(b.notas, 200), nombre = texto(b.nombre, 60) || 'Mesero';
  const n = (await q('SELECT * FROM negocios WHERE id=$1', [req.negocioId])).rows[0];
  if (!n.mesas_activo || !(mesa >= 1 && mesa <= n.mesas_cantidad)) err('Elige una mesa válida');
  const pedidos = Array.isArray(b.items) ? b.items : [];
  if (!pedidos.length || pedidos.length > 50) err('Agrega al menos un producto');
  const items = await armarItems(n, pedidos);
  const total = items.reduce((s, i) => s + i.precio * i.cantidad, 0);
  let codigo;
  for (let i = 0; i < 6; i++) { codigo = nuevoCodigo(); if (!(await q('SELECT 1 FROM pedidos WHERE codigo=$1', [codigo])).rowCount) break; }
  await q(`INSERT INTO pedidos (codigo, negocio_id, cliente_nombre, cliente_tel, cliente_dir, notas, items, domicilio, total, metodo_pago, estado, tipo, mesa, terminos_at)
    VALUES ($1,$2,$3,'',$4,$5,$6,0,$7,'mesa','confirmado','mesa',$8, now())`, [codigo, n.id, nombre, 'Mesa ' + mesa, notas, JSON.stringify(items), total, mesa]);
  res.json({ ok: true, codigo, total });
}));
// Mesas: cuentas abiertas (pedidos en mesa sin cobrar)
app.get('/api/mi-negocio/mesas', soloNegocio, h(async (req, res) => {
  const r = await q(`SELECT mesa, count(*)::int AS pedidos, COALESCE(SUM(total),0)::int AS total, min(creado) AS desde,
      count(*) FILTER (WHERE estado='pendiente')::int AS por_aceptar, json_agg(json_build_object('items', items, 'nombre', cliente_nombre) ORDER BY creado) AS detalle
    FROM pedidos WHERE negocio_id=$1 AND tipo='mesa' AND NOT cuenta_cerrada AND estado<>'rechazado' GROUP BY mesa ORDER BY mesa`, [req.negocioId]);
  res.json(r.rows);
}));
app.post('/api/mi-negocio/mesas/:mesa/cerrar', soloNegocio, h(async (req, res) => {
  const metodo = req.body.metodo === 'transferencia' ? 'transferencia' : req.body.metodo === 'efectivo' ? 'efectivo' : null;
  if (!metodo) err('Elige cómo pagó la mesa');
  const r = await q(`UPDATE pedidos SET cuenta_cerrada=true, cerrado_at=now(), metodo_pago=$3, actualizado=now(),
      estado = CASE WHEN estado='rechazado' THEN estado ELSE 'entregado' END
    WHERE negocio_id=$1 AND tipo='mesa' AND mesa=$2 AND NOT cuenta_cerrada RETURNING total, estado`, [req.negocioId, entero(req.params.mesa), metodo]);
  if (!r.rowCount) err('Esa mesa no tiene una cuenta abierta');
  res.json({ ok: true, total: r.rows.filter(x => x.estado !== 'rechazado').reduce((a, x) => a + x.total, 0) });
}));
// Código QR (SVG) para las mesas: solo de enlaces de esta página
app.get('/api/qr.svg', h(async (req, res) => {
  const t = String(req.query.t || '');
  if (t.length > 200 || !/^https?:\/\/[^\s]+$/.test(t)) err('Enlace no válido');
  const svg = await require('qrcode').toString(t, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
}));
app.post('/api/mi-negocio/pedidos/:id/estado', soloNegocio, h(async (req, res) => {
  const nuevo = String(req.body.estado || ''), motivo = texto(req.body.motivo, 200);
  const r = await q(`SELECT p.id, p.estado, p.codigo, p.metodo_pago, p.tipo, p.cliente_nombre, n.nombre AS negocio, n.direccion FROM pedidos p JOIN negocios n ON n.id=p.negocio_id
    WHERE p.id=$1 AND p.negocio_id=$2`, [entero(req.params.id), req.negocioId]);
  const o = r.rows[0];
  if (!o) err('Ese pedido no existe', 404);
  if (!(TRANSICIONES[o.estado] || []).includes(nuevo)) err('Este pedido ya cambió de estado. Actualiza la lista.');
  if (o.tipo === 'mesa' && nuevo === 'en_camino') err('Los pedidos en mesa se marcan como servidos');
  if (nuevo === 'rechazado' && !motivo) err('Escribe el motivo del rechazo');
  let eta = null;
  if (nuevo === 'en_camino') { eta = entero(req.body.eta_min); if (!(eta >= 1 && eta <= 180)) eta = null; }
  await q(`UPDATE pedidos SET estado=$1, motivo=$2, actualizado=now(),
      eta_min = CASE WHEN $1='en_camino' THEN $4::int ELSE eta_min END,
      en_camino_at = CASE WHEN $1='en_camino' THEN now() ELSE en_camino_at END WHERE id=$3`,
    [nuevo, nuevo === 'rechazado' ? motivo : null, o.id, eta]);
  res.json({ ok: true });
  // Aviso al cliente
  const AVISOS = {
    confirmado: o.metodo_pago !== 'transferencia' ? ['✅ Pedido aceptado', `${o.negocio} aceptó tu pedido y lo está preparando.`]
                                             : ['✅ Pago confirmado', `${o.negocio} recibió tu pago y está preparando tu pedido.`],
    en_camino: o.tipo === 'recoger' ? ['🏪 Tu pedido está listo', `Ya puedes recogerlo en ${o.negocio}${o.direccion ? ' (' + o.direccion + ')' : ''}.${o.metodo_pago === 'efectivo' ? ' Lleva el efectivo.' : ''}`] : ['🛵 Tu pedido va en camino', eta ? `Llega en unos ${eta} minutos. ${o.metodo_pago === 'efectivo' ? 'Ten listo el efectivo.' : ''}`.trim() : 'Ya salió de ' + o.negocio + '.'],
    entregado: o.tipo === 'mesa' ? ['🍽️ ¡Tu pedido va para tu mesa!', '¡Buen provecho! Pagas al final, cuando pidas la cuenta.'] : [o.tipo === 'recoger' ? '📦 Pedido recogido' : '📦 Pedido entregado', '¡Buen provecho! Gracias por pedir en PideYa.'],
    rechazado: [o.metodo_pago !== 'transferencia' ? '❌ Pedido rechazado' : '❌ Pago rechazado', motivo]
  };
  if (o.tipo === 'regalo') {   // quien envía el regalo está lejos: los avisos hablan de la persona que lo recibe
    const para = o.cliente_nombre || 'tu persona especial';
    if (AVISOS.en_camino) AVISOS.en_camino = ['🎁 Tu regalo va en camino', `${o.negocio} ya salió a entregarle el regalo a ${para}.`];
    AVISOS.entregado = ['🎁 ¡Regalo entregado!', `${o.negocio} le entregó tu regalo a ${para}. Gracias por usar PideYa.`];
  }
  if (AVISOS[nuevo]) enviarPushCliente(o.id, { titulo: AVISOS[nuevo][0], cuerpo: AVISOS[nuevo][1], tag: 'mipedido-' + o.codigo, url: '/?pedido=' + o.codigo });
}));

// El negocio guarda su ubicación: así queda en su pueblo (y aparece a los clientes de ese pueblo)
app.put('/api/mi-negocio/ubicacion', soloNegocio, h(async (req, res) => {
  limitar('ubic:' + req.negocioId, 20, 60 * 60e3);
  const b = req.body || {}, lat = parseFloat(b.lat), lng = parseFloat(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) err('Ubicación no válida');
  if (lat < -5 || lat > 14 || lng < -82 || lng > -66) err('Esa ubicación no está en Colombia. Guárdala estando en el negocio.');
  let pueblo = null;
  try { pueblo = await puebloParaUbicacion(lat, lng); } catch (e) { console.log('Ubicación: no se pudo asignar pueblo', e.message); }
  const r = await q('UPDATE negocios SET lat=$1, lng=$2, pueblo_id=COALESCE($3, pueblo_id) WHERE id=$4 RETURNING pueblo_id', [lat, lng, pueblo ? pueblo.id : null, req.negocioId]);
  if (!pueblo && r.rows[0].pueblo_id) pueblo = (await q('SELECT * FROM pueblos WHERE id=$1', [r.rows[0].pueblo_id])).rows[0];
  res.json({ ok: true, pueblo: puebloPublico(pueblo) });
}));
app.put('/api/mi-negocio/datos', soloNegocio, h(async (req, res) => {
  const b = req.body || {}, { nombre, whatsapp } = datosNegocioValidos(b), categoria = await categoriaValida(b.categoria);
  await q('UPDATE negocios SET nombre=$1, whatsapp=$2, categoria=$3 WHERE id=$4', [nombre, whatsapp, categoria, req.negocioId]);
  res.json({ ok: true });
}));
app.put('/api/mi-negocio/clave', soloNegocio, h(async (req, res) => {
  limitar('clave:' + req.negocioId, 10, 15 * 60e3);
  const actual = String((req.body && req.body.actual) || ''), nueva = String((req.body && req.body.nueva) || '');
  const r = await q('SELECT clave_hash FROM negocios WHERE id=$1', [req.negocioId]);
  if (!claveValida(actual, r.rows[0].clave_hash)) err('La clave actual no es correcta');
  if (nueva.length < 6) err('La clave nueva debe tener mínimo 6 caracteres');
  if (nueva === actual) err('La clave nueva debe ser distinta a la actual');
  await q('UPDATE negocios SET clave_hash=$1 WHERE id=$2', [hashClave(nueva), req.negocioId]);
  // Se cierran las sesiones en los demás celulares; esta queda abierta
  const token = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1];
  await q('DELETE FROM sesiones WHERE negocio_id=$1 AND token<>$2', [req.negocioId, token]);
  res.json({ ok: true });
}));
app.put('/api/mi-negocio/enlace', soloNegocio, h(async (req, res) => {
  const e = aEnlace(req.body && req.body.enlace);
  if (!enlaceValido(e)) err(RESERVADOS.has(e) ? 'Ese enlace está reservado, elige otro' : 'El enlace debe tener entre 3 y 40 letras o números');
  const ex = await q('SELECT 1 FROM negocios WHERE enlace=$1 AND id<>$2', [e, req.negocioId]);
  if (ex.rows.length) err('Ese enlace ya lo usa otro negocio');
  await q('UPDATE negocios SET enlace=$1 WHERE id=$2', [e, req.negocioId]);
  res.json({ ok: true, enlace: e });
}));

// ---------- suscripciones push ----------
app.get('/api/push/clave', (req, res) => res.json({ clave: VAPID_PUBLICA }));
app.post('/api/mi-negocio/push', soloNegocio, h(async (req, res) => {
  const sub = req.body && req.body.suscripcion;
  const endpoint = sub && String(sub.endpoint || ''), k = (sub && sub.keys) || {};
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !k.p256dh || !k.auth) err('Suscripción no válida');
  await q(`INSERT INTO push_subs (negocio_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
    ON CONFLICT (endpoint) DO UPDATE SET negocio_id=EXCLUDED.negocio_id, p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth, creado=now()`,
    [req.negocioId, endpoint, String(k.p256dh).slice(0, 200), String(k.auth).slice(0, 100)]);
  const r = await q('SELECT count(*)::int AS n FROM push_subs WHERE negocio_id=$1', [req.negocioId]);
  res.json({ ok: true, dispositivos: r.rows[0].n });
}));
app.delete('/api/mi-negocio/push', soloNegocio, h(async (req, res) => {
  await q('DELETE FROM push_subs WHERE negocio_id=$1 AND endpoint=$2', [req.negocioId, String((req.body && req.body.endpoint) || '')]);
  res.json({ ok: true });
}));
app.post('/api/mi-negocio/push/prueba', soloNegocio, h(async (req, res) => {
  const r = await q('SELECT count(*)::int AS n FROM push_subs WHERE negocio_id=$1', [req.negocioId]);
  if (!r.rows[0].n) err('Este negocio no tiene celulares con notificaciones activadas');
  await enviarPush(req.negocioId, { titulo: '🔔 Prueba de PideYa', cuerpo: 'Así te llegarán los pedidos nuevos, aunque tengas la pantalla bloqueada.', tag: 'prueba', url: '/?panel=pedidos' });
  res.json({ ok: true, dispositivos: r.rows[0].n });
}));

// ---------- contabilidad ----------
// Cuenta como ingreso: transferencias confirmadas o entregadas, y efectivo ya entregado (cobrado).
const FECHA_P = `(p.creado AT TIME ZONE 'America/Bogota')::date`;
const INGRESO = `((p.metodo_pago='transferencia' AND p.estado IN ('confirmado','en_camino','entregado')) OR (p.metodo_pago='efectivo' AND p.estado='entregado'))`;
function rangoFechas(req) {
  const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  const f = /^\d{4}-\d{2}-\d{2}$/;
  const desde = f.test(req.query.desde || '') ? req.query.desde : hoy;
  const hasta = f.test(req.query.hasta || '') ? req.query.hasta : hoy;
  if (desde > hasta) err('La fecha inicial no puede ser después de la final');
  return { desde, hasta };
}
app.get('/api/mi-negocio/contabilidad', soloNegocio, h(async (req, res) => {
  const { desde, hasta } = rangoFechas(req);
  const W = `p.negocio_id=$1 AND ${FECHA_P} BETWEEN $2 AND $3`, args = [req.negocioId, desde, hasta];
  const [r, dias, prods] = await Promise.all([
    q(`SELECT
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO}),0)::int AS total, COUNT(*) FILTER (WHERE ${INGRESO})::int AS pedidos,
        COALESCE(SUM(domicilio) FILTER (WHERE ${INGRESO}),0)::int AS domicilios,
        COUNT(*) FILTER (WHERE ${INGRESO} AND tipo='recoger')::int AS recogidos,
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO} AND metodo_pago='efectivo'),0)::int AS ef_total,
        COUNT(*) FILTER (WHERE ${INGRESO} AND metodo_pago='efectivo')::int AS ef_pedidos,
        COALESCE(SUM(total) FILTER (WHERE ${INGRESO} AND metodo_pago='transferencia'),0)::int AS tr_total,
        COUNT(*) FILTER (WHERE ${INGRESO} AND metodo_pago='transferencia')::int AS tr_pedidos,
        COALESCE(SUM(total) FILTER (WHERE metodo_pago='efectivo' AND estado IN ('pendiente','confirmado','en_camino')),0)::int AS cobrar_total,
        COUNT(*) FILTER (WHERE metodo_pago='efectivo' AND estado IN ('pendiente','confirmado','en_camino'))::int AS cobrar_pedidos,
        COALESCE(SUM(total) FILTER (WHERE estado='por_verificar'),0)::int AS verificar_total,
        COUNT(*) FILTER (WHERE estado='por_verificar')::int AS verificar_pedidos,
        COUNT(*) FILTER (WHERE estado='rechazado')::int AS rechazados
      FROM pedidos p WHERE ${W}`, args),
    q(`SELECT to_char(${FECHA_P}, 'YYYY-MM-DD') AS fecha,
        COALESCE(SUM(total) FILTER (WHERE metodo_pago='efectivo'),0)::int AS efectivo,
        COALESCE(SUM(total) FILTER (WHERE metodo_pago='transferencia'),0)::int AS transferencia,
        SUM(total)::int AS total, COUNT(*)::int AS pedidos
      FROM pedidos p WHERE ${W} AND ${INGRESO} GROUP BY 1 ORDER BY 1 DESC LIMIT 120`, args),
    q(`SELECT i->>'nombre' AS nombre, SUM((i->>'cantidad')::int)::int AS cantidad, SUM((i->>'precio')::int * (i->>'cantidad')::int)::int AS total
      FROM pedidos p, jsonb_array_elements(p.items) i WHERE ${W} AND ${INGRESO} GROUP BY 1 ORDER BY 3 DESC LIMIT 10`, args)
  ]);
  const x = r.rows[0];
  res.json({ desde, hasta,
    general: { total: x.total, pedidos: x.pedidos, productos: x.total - x.domicilios, domicilios: x.domicilios, recogidos: x.recogidos },
    efectivo: { total: x.ef_total, pedidos: x.ef_pedidos },
    transferencia: { total: x.tr_total, pedidos: x.tr_pedidos },
    por_cobrar: { total: x.cobrar_total, pedidos: x.cobrar_pedidos },
    por_verificar: { total: x.verificar_total, pedidos: x.verificar_pedidos },
    rechazados: x.rechazados, dias: dias.rows, productos: prods.rows });
}));
// Descarga para Excel (separado por punto y coma, con BOM para que Excel lea bien las tildes)
app.get('/api/mi-negocio/contabilidad.csv', soloNegocio, h(async (req, res) => {
  const { desde, hasta } = rangoFechas(req);
  const r = await q(`SELECT p.*, to_char(p.creado AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD') AS f, to_char(p.creado AT TIME ZONE 'America/Bogota', 'HH24:MI') AS hr,
      ${INGRESO} AS cuenta FROM pedidos p WHERE p.negocio_id=$1 AND ${FECHA_P} BETWEEN $2 AND $3 ORDER BY p.creado`, [req.negocioId, desde, hasta]);
  const ESTADOS = { pendiente: 'Esperando aceptar', por_verificar: 'Pago por verificar', confirmado: 'En preparación', en_camino: 'En camino', entregado: 'Entregado', rechazado: 'Rechazado' };
  const c = v => { const t = String(v ?? ''); return /[;"\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const filas = [['Fecha', 'Hora', 'Código', 'Cliente', 'Teléfono', 'Método de pago', 'Estado', 'Productos', 'Valor productos', 'Domicilio', 'Total', 'Cuenta como ingreso']];
  for (const o of r.rows) filas.push([o.f, o.hr, o.codigo, o.cliente_nombre, o.cliente_tel, o.metodo_pago === 'efectivo' ? 'Efectivo' : 'Transferencia',
    ESTADOS[o.estado] || o.estado, o.items.map(i => i.cantidad + 'x ' + i.nombre + ((i.adicionales || []).length ? ' (+ ' + i.adicionales.map(a => a.nombre).join(', ') + ')' : '')).join(', '), o.total - o.domicilio, o.domicilio, o.total, o.cuenta ? 'Sí' : 'No']);
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="contabilidad-${desde}-a-${hasta}.csv"`)
    .send('\ufeff' + filas.map(f => f.map(c).join(';')).join('\r\n'));
}));

// productos
async function datosProducto(body) {
  const nombre = texto(body.nombre, 80), precio = entero(body.precio);
  if (nombre.length < 2) err('Escribe el nombre del producto');
  if (!(precio > 0 && precio <= 10000000)) err('Escribe un precio válido');
  return { nombre, precio, descripcion: texto(body.descripcion, 200), seccion: await categoriaProductoValida(body.seccion), adicionales: adicionalesValidos(body.adicionales) };
}
// Adicionales de un producto: [{nombre, precio}] (máx. 20). Precio 0 = adicional gratis (ej: "Sin cebolla")
function adicionalesValidos(v) {
  let lista = [];
  if (v === undefined || v === null || v === '') return [];
  try { lista = typeof v === 'string' ? JSON.parse(v) : v; } catch { err('Los adicionales llegaron dañados'); }
  if (!Array.isArray(lista)) err('Los adicionales llegaron dañados');
  const out = [];
  for (const a of lista) {
    const nombre = texto(a && a.nombre, 50), precio = entero(a && a.precio === '' ? 0 : a && a.precio);
    if (!nombre && !a.precio) continue;                       // fila vacía
    if (nombre.length < 2) err('Escribe el nombre de cada adicional');
    if (!(precio >= 0 && precio <= 1000000)) err('Revisa el precio del adicional "' + nombre + '"');
    if (out.some(x => sinTildes(x.nombre) === sinTildes(nombre))) err('El adicional "' + nombre + '" está repetido');
    out.push({ nombre, precio });
  }
  if (out.length > 20) err('Máximo 20 adicionales por producto');
  return out;
}
app.post('/api/productos', soloNegocio, conArchivo('img'), h(async (req, res) => {
  const d = await datosProducto(req.body);
  const imgId = await guardarImagen(req.file);
  const r = await q(`INSERT INTO productos (negocio_id, nombre, precio, descripcion, seccion, img_id, adicionales) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [req.negocioId, d.nombre, d.precio, d.descripcion, d.seccion, imgId, JSON.stringify(d.adicionales)]);
  res.json({ id: r.rows[0].id });
}));
app.put('/api/productos/:id', soloNegocio, conArchivo('img'), h(async (req, res) => {
  const id = entero(req.params.id), d = await datosProducto(req.body);
  const r = await q('SELECT img_id, seccion FROM productos WHERE id=$1 AND negocio_id=$2', [id, req.negocioId]);
  if (!r.rows[0]) err('Ese producto no existe', 404);
  let imgId = r.rows[0].img_id;
  const viejo = imgId;
  if (req.file) imgId = await guardarImagen(req.file);
  else if (req.body.quitar_img === '1') imgId = null;
  await q('UPDATE productos SET nombre=$1, precio=$2, descripcion=$3, seccion=$4, img_id=$5, adicionales=$7 WHERE id=$6',
    [d.nombre, d.precio, d.descripcion, d.seccion, imgId, id, JSON.stringify(d.adicionales)]);
  if (viejo && viejo !== imgId) await borrarImagen(viejo);
  res.json({ ok: true });
}));
app.post('/api/productos/:id/agotado', soloNegocio, h(async (req, res) => {
  const r = await q('UPDATE productos SET agotado=$1 WHERE id=$2 AND negocio_id=$3', [!!req.body.agotado, entero(req.params.id), req.negocioId]);
  if (!r.rowCount) err('Ese producto no existe', 404);
  res.json({ ok: true });
}));
app.delete('/api/productos/:id', soloNegocio, h(async (req, res) => {
  const r = await q('DELETE FROM productos WHERE id=$1 AND negocio_id=$2 RETURNING img_id', [entero(req.params.id), req.negocioId]);
  if (!r.rows[0]) err('Ese producto no existe', 404);
  await borrarImagen(r.rows[0].img_id);
  res.json({ ok: true });
}));

// ---------- página y errores ----------
// Solo se entrega index.html (nunca server.js ni otros archivos del repo).
// Para el enlace de un negocio se agregan etiquetas de vista previa (WhatsApp, Facebook) con su nombre y foto.
const PAGINA = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
// Versión de la página: si cambia, los paneles abiertos muestran "Hay una versión nueva"
const VERSION = crypto.createHash('sha1').update(PAGINA).digest('hex').slice(0, 10);
app.get('/api/version', (req, res) => res.set('Cache-Control', 'no-store').json({ version: VERSION }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));
app.get(['/manifest.json', '/icono-192.png', '/icono-512.png'], (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').sendFile(path.join(__dirname, req.path.slice(1)));
});
app.get('/sw.js', (req, res) => { res.set('Cache-Control', 'no-cache').type('application/javascript').sendFile(path.join(__dirname, 'sw.js')); });
const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
app.use(h(async (req, res) => {
  const base = `${req.protocol}://${req.get('host')}`;
  let titulo = 'PideYa · Domicilios en tu pueblo', desc = 'Pide comida y más a domicilio en tu pueblo. Paga en efectivo o por transferencia.';
  let imagen = base + '/icono-512.png', url = base + '/';
  let slug = ''; try { slug = decodeURIComponent(req.path.slice(1)).toLowerCase(); } catch (e) {}
  if (req.method === 'GET' && slug && /^[a-z0-9-]{3,40}$/.test(slug)) {
    const r = await q('SELECT n.nombre, n.categoria, n.img_id, n.enlace, COALESCE(p.nombre, $2) AS pueblo FROM negocios n LEFT JOIN pueblos p ON p.id=n.pueblo_id WHERE n.enlace=$1 AND n.estado=$3', [slug, 'tu pueblo', 'activo']);
    const n = r.rows[0];
    if (n) {
      titulo = `${n.nombre} · PideYa`; desc = `Mira el menú de ${n.nombre} (${n.categoria}) y pide a domicilio en ${n.pueblo}.`;
      if (n.img_id) imagen = base + '/img/' + n.img_id; url = base + '/' + n.enlace;
    }
  }
  const meta = `<title>${escHtml(titulo)}</title>
<meta name="description" content="${escHtml(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="PideYa">
<meta property="og:title" content="${escHtml(titulo)}"><meta property="og:description" content="${escHtml(desc)}">
<meta property="og:image" content="${escHtml(imagen)}"><meta property="og:url" content="${escHtml(url)}">
<meta name="twitter:card" content="summary_large_image">`;
  res.set('Cache-Control', 'no-cache').type('html').send(PAGINA.replace('<title>PideYa · Domicilios en tu pueblo</title>', meta));
}));
app.use((e, req, res, next) => {
  if (e instanceof ErrorApp) return res.status(e.status).json({ error: e.message });
  if (e.type === 'entity.parse.failed') return res.status(400).json({ error: 'Datos no válidos' });
  console.error(e);
  res.status(500).json({ error: 'Algo salió mal en el servidor. Intenta de nuevo.' });
});

iniciarDB()
  .then(() => app.listen(PORT, () => console.log('PideYa escuchando en el puerto ' + PORT + (ADMIN_PASS ? '' : ' (OJO: falta ADMIN_PASS)'))))
  .catch(e => { console.error('No se pudo iniciar la base de datos:', e); process.exit(1); });
