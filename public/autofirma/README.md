# Cliente @firma JavaScript (autoscript.js)

Vendorizado desde el repositorio oficial de MINHAP / SGAD.

- **Origen**: https://github.com/ctt-gob-es/clienteafirma — `afirma-ui-miniapplet-deploy/src/main/webapp/js/autoscript.js`
- **Rama / commit**: `master`
- **Versión**: 1.10.1 (la propia variable `VERSION` del fichero)
- **Licencia**: EUPL v1.1 / GPL v2 (a elección, según declaración de MINHAP). Conservar este aviso si se redistribuye fdo.
- **SHA-256**: `649ACE348A9E4478436ED0FAB32922B401E31F3EF6461949882A9BD95C8BE5EC`
- **Tamaño**: 255 151 bytes

## Cómo se usa

`fdo` carga este fichero perezosamente al pulsar "Firmar con Autofirma".
La integración vive en `src/components/app/lib/autofirma.ts`.

## Pre-requisitos del cliente

Para que el botón funcione, en el equipo del usuario:

1. **Instalar Autofirma 1.6.5 o superior** desde https://firmaelectronica.gob.es/Home/Descargas.html
2. Tener al menos un certificado digital válido en el almacén del sistema
   (DNIe + lector, FNMT, certificado de empleado público de JCCM, etc.).
3. Permitir la primera vez que el navegador lance el protocolo `afirma://`.

`fdo` usa el modo WebSocket (modern, sin servlet remoto), así que la
instalación estándar de Autofirma instala la CA local que firma los
certificados de su WebSocket. Si el navegador no confía en la CA, la
conexión `wss://127.0.0.1:PORT` falla y el botón devuelve un error.

## Cómo actualizar

```bash
curl -L \
  https://raw.githubusercontent.com/ctt-gob-es/clienteafirma/master/afirma-ui-miniapplet-deploy/src/main/webapp/js/autoscript.js \
  -o public/autofirma/autoscript.js
```

Después actualiza el SHA-256 de arriba con:

```bash
sha256sum public/autofirma/autoscript.js   # macOS/Linux
Get-FileHash public/autofirma/autoscript.js -Algorithm SHA256   # Windows
```
