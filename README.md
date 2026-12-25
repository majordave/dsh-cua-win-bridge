# dsh-cua-win-bridge

Plugin de [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) para usar Computer Use en Windows desde un DSH que corre en WSL. Pide permiso por aplicación con la tarjeta nativa de DSH, con el icono de la app. No tiene dependencias externas.

## Por qué existe

`cua-mcp`, el servidor MCP de Computer Use de DSH, pide permiso mediante *form elicitation*. El cliente MCP integrado (`dsh-mcp-client`) no la soporta, así que solo funcionaría con `DSH_CUA_CONSENT=allow`, que aprueba todo sin preguntar. Este plugin abre su propia conexión y convierte cada solicitud en una tarjeta de aprobación.

## Requisitos

- WSL con interoperabilidad de Windows y Node.js instalado en Windows.
- DSH `0.4.0-alpha.1`, la única versión probada. Pide Node `^24.22.3 || >=26.13.1`; con 24.15.0 npm avisa, pero funcionó.
- Probado en Windows 11 ARM64. En x64 no se ha probado.

## Instalación

1. En PowerShell, instala DSH en una carpeta de Windows y crea su perfil `cua-mcp`:

   ```powershell
   mkdir $env:USERPROFILE\dsh-cua-win; cd $env:USERPROFILE\dsh-cua-win
   npm init -y
   npm install @deepseek-ai/dsh@0.4.0-alpha.1
   $env:DSH_HOME = "$PWD\.dsh-home"
   node node_modules\@deepseek-ai\dsh\lib\bin.js --profile cua-mcp --help
   ```

2. **Solo en ARM64:** el paquete trae únicamente el helper x64, que funciona emulado. Indícalo en `.dsh-home\profiles\cua-mcp\cordis.patch.yml`, con tu ruta absoluta:

   ```yaml
   - id: cua-mcp-provider-windows
     config:
       agentPreset: ptc
       screenshotTarget:
         longEdge: 2048
         maxBytes: 2097152
       helperPath: 'C:\Users\you\dsh-cua-win\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe'
   ```

3. En el `package.json` del perfil de DSH en WSL, agrega la dependencia `"dsh-cua-win-bridge": "github:majordave/dsh-cua-win-bridge"` y añade `"dsh-cua-win-bridge"` a `dsh.profile.bundles`. Instala las dependencias del perfil.

4. Indica la carpeta del paso 1 en el `cordis.patch.yml` de ese perfil y reinicia DSH:

   ```yaml
   - id: cua-win-bridge
     config:
       installDir: 'C:\Users\you\dsh-cua-win'
   ```

## Configuración

| Campo | Valor por defecto | Uso |
|---|---|---|
| `installDir` | `$DSH_CUA_WIN_DIR`, o la carpeta padre del plugin si contiene DSH | Instalación de DSH en Windows; acepta `C:\...` o `/mnt/c/...` |
| `toolPrefix` | `cua_win_` | Prefijo de las herramientas |
| `command` | `/mnt/c/Program Files/nodejs/node.exe` | Node de Windows |
| `callTimeoutMs` | `120000` | Límite por llamada, **incluido el tiempo que tardas en responder la tarjeta** |
| `enabled` | `true` | Activa el plugin |

## Herramientas

- `cua_win_get_api_reference`: devuelve la referencia de la API `cua`.
- `cua_win_run_code`: ejecuta un programa contra el escritorio de Windows.
- `cua_win_reset`: descarta el estado del programa.

Cada agente tiene su propio proceso `cua-mcp`, que se inicia al primer uso y se cierra con el agente.

## Seguridad

- Una app autorizada queda visible y controlable para el agente, incluido su contenido. **Recordar mi elección** guarda la decisión para sesiones futuras.
- No cambies `DSH_CUA_CONSENT` a `allow` salvo que quieras aprobar todas las apps y el control de ratón y teclado sin preguntas.

## Tests

```bash
npm test
```

## Licencia

MIT
