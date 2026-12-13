# Despliegue de TECA en Ubuntu con Plesk

Esta guía publica el frontend y la API bajo el mismo origen HTTPS. El esquema recomendado es:

- `https://teca.example.com/`: frontend estático.
- `https://teca.example.com/api/`: proxy interno a Express en `127.0.0.1:3000`.
- PostgreSQL y los documentos clínicos no son públicos.

Sustituye `teca.example.com` y las rutas de ejemplo por los valores del servidor. No copies secretos en el repositorio.

## 1. Requisitos y directorios

Instala una versión LTS de Node compatible con las dependencias, PostgreSQL y las extensiones Node.js y SSL de Plesk. Reserva estos directorios fuera de `httpdocs`:

```text
/var/www/vhosts/teca.example.com/app/server
/var/lib/teca/documents
/var/lib/teca/templates
/var/backups/teca
```

El usuario que ejecuta Express debe tener lectura y escritura en `documents`, y solo lectura en `templates`. Los archivos deben mantenerse privados; no crees alias web hacia esos directorios.

Los documentos de los clientes no se editan en el servidor: se abren con el Word y el Excel del ordenador de la clínica a través del auxiliar de TECA (ver «Ordenador del Excel maestro»).

## 2. Copia de seguridad antes de actualizar

Antes de cualquier cambio de esquema, detén temporalmente las escrituras o activa mantenimiento y crea una copia coordinada de PostgreSQL y de los documentos:

```sh
pg_dump "$DATABASE_URL" --format=custom --file=/var/backups/teca/db_teca-AAAA-MM-DD.dump
tar -C /var/lib/teca -czf /var/backups/teca/documents-AAAA-MM-DD.tar.gz documents
pg_restore --list /var/backups/teca/db_teca-AAAA-MM-DD.dump >/dev/null
tar -tzf /var/backups/teca/documents-AAAA-MM-DD.tar.gz >/dev/null
```

Protege `/var/backups/teca`, cifra la copia externa y prueba periódicamente una restauración en otro entorno. Configura Plesk o el sistema de copias para incluir `/var/lib/teca/documents`; las copias normales de `httpdocs` no lo incluyen.

## 3. API y base de datos

En el directorio del servidor:

```sh
npm ci
npx prisma validate
npx prisma generate
npm test
```

Configura el entorno de producción desde Plesk o en un archivo con permisos `0600` que no esté bajo la raíz pública:

```dotenv
NODE_ENV=production
PORT=3000
BIND_HOST=127.0.0.1
DATABASE_URL=postgresql://USUARIO:CONTRASENA@127.0.0.1:5432/BASE_DE_DATOS?schema=public
JWT_SECRET=VALOR_ALEATORIO_DE_AL_MENOS_32_BYTES
JWT_TTL_SECONDS=900
JWT_ISSUER=teca-api
JWT_AUDIENCE=teca-web
CORS_ALLOWED_ORIGINS=https://teca.example.com
FRONTEND_URL=https://teca.example.com
DOCUMENT_STORAGE_PATH=/var/lib/teca/documents
USER_GMAIL=
PASSWORD_APP=
```

Genera `JWT_SECRET` con `openssl rand -hex 32`. Configura también Twilio si se van a enviar SMS. Elimina las variables `BOOTSTRAP_ADMIN_*` después de crear el primer administrador.

Copia de forma privada la carpeta completa `Ejemplos clientes` dentro de la raíz de `Teca-Servidor`, conservando exactamente este nombre y estructura:

```text
Teca-Servidor/Ejemplos clientes/
  Pacientes/PACIENTES.xlsm
  Datos adjuntos/
  Fichas Paciente/FICHA.XLS
  Fichas Paciente/VISCERAL Y CRANEAL.doc
  Fichas Paciente/HISTORIAL CLINICO.docx
```

No la coloques dentro de la raíz pública del frontend ni la subas a Git: puede contener datos clínicos. El backend usa esa ubicación automáticamente. Solo si el proveedor obliga a almacenarla en otro sitio privado, configura `LEGACY_EXAMPLES_PATH` con la ruta absoluta; las variables específicas `LEGACY_PATIENTS_FILE`, `LEGACY_ATTACHMENTS_PATH` y `PATIENT_TEMPLATE_PATH` siguen disponibles para casos excepcionales.

### Actualización del esquema existente

No uses `prisma db push` en producción. Después de validar la copia y confirmar que `DATABASE_URL` apunta a la base correcta, aplica cada actualización SQL una sola vez y registra la fecha:

```sh
npx prisma db execute --file prisma/security_schema_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/clinic_documents_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/clinic_pricing_backup_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/customer_archive_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/access_log_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/user_access_update.sql --schema prisma/schema.prisma
npx prisma db execute --file prisma/excel_sync_update.sql --schema prisma/schema.prisma
npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code
```

Tras aplicar los SQL, repara los teléfonos importados antes de esta versión (se guardaban solo como texto, sin prefijo ni número separados). Primero simula y revisa el informe que se genera en `migration-reports/`; después aplica:

```sh
npm run phones:plan
npm run phones:apply
```

Los teléfonos que no se puedan interpretar (cifras de menos o de más) aparecen en el informe como `toReview` para corregirlos a mano en la ficha del paciente.

No vuelvas a ejecutar `security_schema_update.sql` sobre una base ya actualizada. Si el último comando muestra diferencias, detén el despliegue y revísalas antes de arrancar la aplicación.

Ejecuta `app.js` con la extensión Node.js de Plesk o con un servicio que reinicie el proceso si falla. Debe escuchar únicamente en `127.0.0.1:3000`; no abras ese puerto en el cortafuegos. Tras cada despliegue reinicia el proceso desde Plesk.

## 4. Frontend

En el equipo de compilación o en el servidor:

```sh
npm ci
VITE_API_URL=https://teca.example.com/api npm run build
```

Publica todo `dist/` en `httpdocs`. Si venías de una versión con editor LibreOffice, borra `httpdocs/office/` (unos 330 MB): ya no se usa, y cada navegador elimina solo la copia que guardó.

El proxy conserva `/api` en el navegador y lo elimina antes de llegar a Express. En “Apache & nginx Settings” del dominio, establece `client_max_body_size 30m` y añade el equivalente de estas directivas nginx, adaptándolo si Plesk ya gestiona algún bloque `location`:

```nginx
client_max_body_size 30m;

add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "no-referrer" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;

location = /api {
    return 308 /api/;
}

location ^~ /api/ {
    proxy_pass http://127.0.0.1:3000/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
}
```

Para el enrutamiento SPA, configura una reescritura hacia `/index.html` solo cuando el archivo o directorio solicitado no exista. Con Apache detrás de Plesk, coloca esto en `httpdocs/.htaccess`:

```apache
Options -MultiViews
RewriteEngine On
RewriteCond %{REQUEST_URI} !^/api/
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule ^ index.html [L]
```

No añadas un segundo `location /` si la plantilla nginx de Plesk ya lo define. Valida siempre la configuración antes de aplicarla y conserva el proxy HTTPS de Plesk.

## 5. Verificación posterior

Comprueba desde una sesión privada del navegador:

```sh
curl -I https://teca.example.com/
curl -I https://teca.example.com/api/system-status
```

`/api/system-status` debe responder `401` sin sesión; tras iniciar sesión como administrador, la pantalla de estado debe confirmar base de datos, almacenamiento y correo.

Finalmente verifica:

1. Inicio y cierre de sesión, incluida la opción de 30 días.
2. Creación y edición de una cita.
3. En el ordenador del Excel, «Clientes → Carpeta de TECA» indica carpeta elegida y servidor conectado.
4. Abrir un Word y un Excel desde «Documentación» de un cliente: se abren con Word y Excel del ordenador.
5. Crear un cliente en TECA: aparece en `PACIENTES.xlsm` con su carpeta y plantillas en `Datos adjuntos`.

Los `.xlsm` se conservan como originales/versiones; no habilites ni ejecutes sus macros. Supervisa espacio libre, PostgreSQL, el proceso Node y el tamaño de `/var/lib/teca/documents`. Rota logs y conserva al menos una copia externa cifrada.

## Ordenador del Excel maestro

Los clientes salen del Excel maestro (`Pacientes\PACIENTES.xlsm`) del ordenador de la clínica. En ese ordenador se instala el auxiliar de TECA (`Teca-Auxiliar`, ver su `README.md`). Desde TECA, en **Clientes → Carpeta de TECA**: elegir la carpeta principal y pulsar **Conectar con el servidor**. El auxiliar envía al servidor solo nombre, carpeta y teléfonos de cada fila, al guardar el Excel y cada 3 minutos, y añade al Excel los clientes creados en TECA.

El servidor ya no guarda datos personales ni documentos. Para borrar los que quedaron de la importación, después de hacer copia de PostgreSQL y de `DOCUMENT_STORAGE_PATH`:

```sh
npm run cleanup:plan                          # solo cuenta lo que se borraría
npm run cleanup:apply -- --confirmo-borrado   # irreversible
```
