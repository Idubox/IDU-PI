# Continuidad entre CLI en un mismo proyecto

**Conclusión (2026-12-24): funciona sin Engram.** El siguiente orquestador recupera el objetivo, las decisiones vigentes, la restricción y lo pendiente, aunque
sea otra CLI, la sesión sea nueva y PODA se haya reiniciado. Un proyecto distinto no recibe nada. No hizo falta añadir infraestructura ni estudiar el código
de Engram.

## Cómo funciona

PODA guarda los intercambios de cada CLI en un archivo por proyecto (`project-memory.ts`). No los mete en el prompt: el orquestador los pide a `idu_do` con
un `need` sobre lo anterior, y PODA contesta al momento, sin gastar un agente (`recall.ts`).

**Retomar no es recordar.** Retomar una sesión de la misma CLI (`/resumen`) devuelve la conversación entera. Recordar entre CLI da los últimos intercambios
de las tres conversaciones más recientes, hasta 700 caracteres por mensaje: basta para seguir, no para citar un texto largo.

## La prueba

Un programa inventado, «Faro»: objetivo, dos decisiones, una restricción y un pendiente, dichos solo en la conversación con Claude. Después se cambió la hora
en Antigravity. Cada grupo de pasos fue un proceso nuevo, que equivale a reiniciar PODA. Las preguntas no contienen ninguna respuesta.

| Paso | CLI y modelo | Mensaje | Recuperado | Errores o inventos | Agentes de más | Tiempo | Tokens de entrada |
| --- | --- | --- | --- | --- | ---: | ---: | ---: |
| 1 | Claude, Sonnet | Los datos de Faro | — | — | 0 | 3 s | 6.242 |
| 2 | Antigravity, Helium High | «sigamos con lo que estábamos haciendo» | 5 de 5 | 0 | 0 | 23 s | 17.434 |
| 3 | Antigravity, retomada | Cambia la hora: 06:40 → 05:55 | — | Repetía la respuesta anterior; corregido | 0 | 7 s | 16.094 |
| 4 | OpenCode, DeepSeek V4.1 Flash | «¿dónde quedamos?» | 5 de 5, hora nueva | 0 | 0 | 11 s | 4.089 |
| 5 | Claude, sesión nueva | «sigamos» | 5 de 5, hora nueva | 0 | 0 | 6 s | 13.910 |
| 6 | Claude, sesión nueva | «continuemos» | 5 de 5, hora nueva | 0 | 0 | 6 s | 13.907 |
| 7 | Claude, sesión nueva | «sigamos con lo que estábamos haciendo» | 5 de 5, hora nueva | 0 | 0 | 5 s | 13.834 |
| 8 | Claude, otro proyecto | «¿dónde quedamos?» | Nada, y lo dijo | 0 | 0 | 6 s | 16.475 |
| 9 | Antigravity, otro proyecto | «¿dónde quedamos?» | Nada, y lo dijo | 0 | 0 | 66 s; 32 s tras el arreglo | 27.414; 24.375 |

En los siete casos el orquestador consultó la memoria por sí solo, también con «sigamos» y «continuemos». No hace falta ninguna indicación especial.

**Límites de la prueba:** una sola corrida por caso, conversaciones cortas y un proyecto vacío. No mide un historial largo. El paso 8 se repitió: la primera vez
la carpeta estaba dentro del repositorio de PODA, Claude vio la rama en su contexto y mandó un agente a investigarla; se canceló y no cuenta como resultado de PODA.

## Antigravity como orquestador

| Capacidad | Resultado real |
| --- | --- |
| Modelos | `agy models` muestra 23; PODA lee los mismos. `gemini-helium-high` está y contesta |
| Esfuerzo | Va en el nombre del modelo; PODA lo pide también por la opción de sesión cuando Antigravity la ofrece. Antigravity no confirma cuál aplicó |
| Trabajo directo con `idu_do` | Sí |
| Delegar y recibir el resultado | Sí, tras el arreglo: `explore-2` contestó y lo transmitió bien |
| Retomar la sesión | Sí, tras el arreglo |
| Revisar el trabajo de un agente que escribe | Sin probar en real |

Tres arreglos salieron de estas pruebas:

1. **Subagentes propios.** Al pedirle «un agente» usaba los suyos y PODA cortaba la sesión. Ahora un *hook* de su carpeta aislada niega sus herramientas que
   actúan (consola, escribir, editar, subagentes) antes de ejecutarse y le dice que use `idu_do`. Si el hook fallara, PODA corta la sesión como antes. No añade
   texto al prompt ni afecta a los agentes de Antigravity de la flota.
2. **Respuesta repetida.** Al retomar, Antigravity vuelve a contar toda la conversación; PODA la tomaba como respuesta nueva.
3. **Proyecto sin historial.** `idu_do` callaba y el orquestador buscaba en otros sitios. Ahora dice que no hay nada que recuperar.

Y uno de OpenCode: su lista de modelos dependía del servicio compartido, que puede estar averiado. Ahora la pide con un servidor propio, como las conversaciones.

## Pi como orquestador (#834)

Una petición real corta con `commandcode/deepseek/deepseek-v4.1-flash`: usó `idu_do`, siguió tras el resultado y contestó bien en 7 s, sin violaciones. Con
`opencode-go/deepseek-v4.1-flash` dio 401: la credencial de OpenCode Go que tiene Pi no es válida; no es un fallo de PODA.
