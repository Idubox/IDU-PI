# Guía de uso: PODA en tus proyectos

## Empezar en un proyecto

1. Abre una terminal en la carpeta del proyecto y escribe `poda`. No hay nada que instalar en el proyecto.
2. Mira arriba la CLI y el modelo del orquestador. Para cambiarlos, «Cambiar de orquestador», abajo.
3. Si el proyecto necesita otra flota, `/flotas` → la flota → **Vincular a este proyecto**. Con datos delicados, usa una de nivel `critico`.
4. Escribe lo que quieres, con el resultado esperado y cómo se comprueba. El orquestador decide si lo hace o lo delega.
5. Las pruebas de `package.json` que ya están en git se pueden ejecutar. Las nuevas se aprueban con `/pruebas`.

## Editar un agente

`/agentes` (también `/agente`), escribe para buscar, muévete con las flechas y pulsa **Enter**, o haz clic. Se abre todo lo que puedes hacer con él:

| Opción | Qué hace |
| --- | --- |
| Escribirle | Tu próximo mensaje va a ese agente. Es la primera: Enter dos veces desde la lista |
| Usar como orquestador | Abre una conversación nueva con su CLI, modelo y esfuerzo |
| Cambiar modelo o esfuerzo | Los modelos de la CLI que usa ahora. Arriba, **Otra CLI o proveedor…** |
| Cambiar CLI | Eliges la CLI y después uno de sus modelos. Se guardan juntos |
| Cambiar función (rol) | Le da un nombre de esa función: `audit-2` pasa a `work-4` |
| Cambiar permisos | Solo lee, o escribe |
| Probar agente | Una petición real corta: gasta de esa cuenta |

**Esc** vuelve a la lista anterior sin cambiar nada. Los atajos siguen: Ctrl+E modelo, Ctrl+G acciones, Ctrl+F flotas, Ctrl+O orquestador.

**Pasar un agente a otra CLI o proveedor.** Ejemplo: `design-1`, de Gemini en Antigravity a Opus en Claude Code.

1. `/agentes` → `design-1` → **Cambiar CLI** → `claude`. También vale **Cambiar modelo** → **Otra CLI o proveedor…**
2. Elige el modelo en la lista de `claude`, o escribe su nombre y pulsa Enter. Hasta aquí no se ha guardado nada; Esc vuelve a las CLI.
3. PODA guarda las dos cosas a la vez. Si la combinación no vale, dice por qué y el agente queda como estaba.
4. **Probar agente** confirma que contesta.

Si la otra CLI también puede usar el modelo actual, sale en la lista como «el que usa ahora». Una CLI que no está instalada no se puede elegir.

Lo que conviene saber:

- **Vale desde la próxima delegación.** Quien está trabajando termina con lo que empezó.
- **Solo cambia ese agente en la flota activa de esa carpeta.** IDU-PI guarda antes una copia del archivo de la flota, junto a él (`.bak-…`).
- **La función es el nombre.** `@audit` busca los agentes que se llaman `audit-…`; por eso cambiarla cambia el nombre. Lo aprendido se queda con el nombre
  anterior, porque era de otra función. Para deshacerlo, elige la función de antes: recupera el primer nombre libre.
- **Cambiar la función nunca cambia los permisos.** Un auditor que pasa a trabajo sigue sin poder escribir hasta que se lo permitas.
- **Las instrucciones van en cada encargo.** Un agente no tiene instrucciones propias guardadas. Lo que sirve para todos va en `AGENTS.md` del proyecto; las
  guías reutilizables, en `/mochila`.
- Un agente de fábrica no cambia de función en una flota que vuelve a añadir los de fábrica: PODA lo dice. Una flota propia (`idu-pi fleet create <nombre>`) sí.

## Cambiar de orquestador

- `/terminal` elige la CLI, `/modelo` el modelo y `/esfuerzo` el esfuerzo.
- O desde `/agentes` → un agente → **Usar como orquestador**.

Cambiar de CLI abre otra conversación. Cambiar solo el modelo o el esfuerzo la conserva.

## Retomar un trabajo

- **La misma conversación:** `/resumen` y elige la sesión.
- **Desde otra CLI, o en una sesión nueva:** escribe «sigamos» o «¿dónde quedamos?». El orquestador consulta la memoria del proyecto. Ver `continuity.md`.

Para algo largo, pide que las decisiones queden en un documento del proyecto: la memoria guarda los últimos intercambios, no todo.

## Mientras trabaja

| Quiero | Comando |
| --- | --- |
| Ver quién trabaja, o parar a uno | `/trabajando`, `/detener work-1` |
| Ver qué archivos cambiaron | `/cambios` |
| Saber cuánto queda en cada cuenta | `/limite`, `/cuota` |
| Saber qué costó y cómo salió | `/resultados` |

## Si algo falla

- **Un agente no arranca:** `/agentes` → **Probar agente** dice por qué. `idu-pi doctor` revisa la instalación.
- **OpenCode contesta error a todo:** cierra PODA y ejecuta `opencode service stop`.
- **Tras actualizar PODA:** reiníciala; una ventana abierta sigue con la versión anterior.

## Quitar Gentle AI y Engram de un PC que usa PODA

PODA e IDU-PI no los necesitan: la memoria es la de PODA. Quien los use puede seguir haciéndolo. Para quitarlos:

1. **Copia antes.** De Engram sirve una copia de su base de datos que Engram pueda abrir, con las mismas filas. En la prueba, la exportación a JSON no se
   pudo volver a importar.
2. **No uses `gentle-ai uninstall --all`.** Ensayado sobre una copia, también quitaba los bloques de IDU-PI, Context7 y las reglas de permisos de Claude.
3. Quita sus plugins y servidores MCP con los comandos de cada CLI, y sus paquetes con npm.
4. En los archivos de instrucciones, borra solo los bloques marcados de Gentle AI y Engram.
5. Mueve sus carpetas a una de cuarentena; no las borres. El borrado definitivo es otra decisión, para cuando lleves un tiempo sin echarlas en falta.
6. Cierra las CLI y los editores que tengan abierto Engram antes del último paso: Windows no deja mover un programa en uso.
7. Reinicia y comprueba que no vuelve ningún proceso, que `idu-pi doctor` está bien y que un agente contesta. `idu-pi update` no los reinstala.
