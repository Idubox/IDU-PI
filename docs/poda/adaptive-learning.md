# Aprendizaje adaptativo (issue #795): estado, datos y diseño

Diciembre de 2026. Todo sale del registro de delegaciones de PODA (1.191 registros, 185 ejecuciones) y se calcula sin llamar a ningún
modelo. **Nada de esto elige por el orquestador**: se muestra en `/aprendizaje` o se anota en sombra.

## Qué hay

| Pieza | Qué dice | Quién la ve |
| --- | --- | --- |
| Calidad por agente | Cuántas ejecuciones salieron bien y cuántas están verificadas | El orquestador y tú |
| Velocidad | Entre qué tiempos cae la mitad de sus trabajos, y cuánto suele parar al orquestador | El orquestador (el rango) y tú |
| Elección en sombra | A quién habría elegido PODA entre agentes parejos, con qué seguridad y qué tiempos esperaba | Solo tú, resumida |
| Consejo de auditoría en sombra | Qué trabajos habría mandado auditar y por qué | Solo tú |
| Cuentas por auditor | Útiles, limpias, sin conclusión, gravedad, y si los archivos señalados se tocaron después | Solo tú |
| Acierto de los tiempos previstos | Cuántas veces el tiempo real cayó en lo esperado | Solo tú |

Código: `learning.ts` (calidad, velocidad, elección) y `advice.ts` (consejo, auditores, tiempos). El historial es la única fuente; todo lo
demás se vuelve a calcular al leerlo, no depende de la pantalla y da siempre lo mismo con los mismos datos, salvo el sorteo de la elección, que
queda anotado. Calcular la situación de todos los agentes y elegir tarda 0,25 ms de mediana (p95 0,64 ms).

## Lo que dicen los datos de hoy

| Pregunta | Resultado | Conclusión |
| --- | --- | --- |
| ¿Predice PODA cuánto tardará un trabajo? | El 36 % cayó en el rango donde debería caer el 50 % (work 47 %, explore 19 %) | Todavía no: depende más de la tarea que del agente |
| ¿Sabe qué agente es mejor entre parejos? | Repitiendo la historia hubo elección en 82 de 159 ejecuciones, con una seguridad media de 0,53 | No: entre dos, eso es casi cara o cruz |
| ¿Salió mejor cuando PODA coincidía? | 48 de 50 bien al coincidir, 30 de 32 al no coincidir | Sin diferencia. Del agente no elegido no se sabe nada |
| ¿Tiene ocasión de elegir? | 83 veces había parejos y solo 3 peticiones nombraban un rol | Casi siempre se nombra un agente exacto |
| ¿Acierta el consejo de auditoría? | Ningún trabajo con archivos anotados tiene una auditoría atribuida | No se puede juzgar |

Por eso la elección sigue en sombra. Activarla hoy sería añadir azar.

## Qué significa cada palabra

| Término | Qué es | Qué no es |
| --- | --- | --- |
| Probabilidad estimada | Los aciertos vistos, con más peso a los recientes | Una garantía |
| Rango | Entre qué valores estaría esa probabilidad con los datos que hay (90 %). Con pocas ejecuciones es ancho | Un margen de calidad |
| Estabilidad (`wins`) | Cuántos de 200 sorteos iguales eligen al mismo agente | Que la elección sea correcta |
| Calidad verificada | Ejecuciones respaldadas por pruebas, auditoría o tu corrección | Que el agente diga que terminó |
| Disponibilidad | Si puede trabajar ahora: cuota, y si arranca | Calidad |
| Tiempo de bloqueo | Lo que paró al orquestador | Lo que tardó el agente |
| Velocidad prevista y observada | El rango anotado antes de empezar y el tiempo real | Lo mismo |

`/aprendizaje` avisa cuando el historial leído no llega a cubrir los días que dice mirar. Una auditoría se atribuye a un trabajo por la
ejecución o por los archivos que revisó (`reviewed`), sin que nadie tenga que anotarlo.

## Cuando se pide un rol y no un agente

Pedir `audit` o `explore` mandaba siempre al primero de la lista. En `audit` era audit-2, que en sus cuatro arranques no dio ninguna
respuesta. Ahora, solo en ese caso (`role-pick.ts`):

1. Fuera los que no tienen cuota, están en pausa o vienen de fallar al arrancar. Si **ninguno** del rol puede trabajar no se arranca a nadie y se dice
   por qué a cada uno; no cuesta nada. Quien no arrancaba vuelve a tener turno un día después de su último intento: es un fallo de
   infraestructura, no de calidad.
2. Fuera los claramente peores (15 puntos), y se prefiere a los que están libres.
3. Entre los demás, el que lleva más tiempo sin trabajar. No hay sorteo: con los mismos datos sale el mismo.
4. Un agente con menos de tres ejecuciones recibe una de cada cuatro peticiones por rol, y solo si es de lectura.

La misma petición repetida va al mismo agente. Nombrar un agente exacto manda siempre y nadie está obligado a pedir por rol. Esto está
activo; lo que sigue, la elección aprendida, continúa en sombra.

## Cómo elige la política en sombra

1. Solo entre agentes del mismo rol, con el mismo permiso de escritura, sin bloqueo de cuota y con tres ejecuciones o más.
2. Si uno es claramente mejor (15 puntos), no hay sorteo: eso ya se le dice al orquestador.
3. Entre los parejos se sortea la calidad de cada uno según lo que hizo y uno de sus tiempos reales. Gana el menor **tiempo hasta una buena
   respuesta** (tiempo dividido por la probabilidad de acierto). Un agente más lento que falla menos puede ganar, y uno con malos resultados
   sigue saliendo a veces: no hay condena permanente y su suerte cambia si mejora.
4. Los resultados antiguos pesan la mitad cada 15 días. Los de otro modelo o CLI en el mismo puesto pesan la cuarta parte: el cambio se nota
   sin empezar de cero.
5. Se anota la elección, su seguridad (`wins`: cuántos de 200 sorteos iguales eligen lo mismo) y los tiempos que esperaba.

**Sin autorrefuerzo**: que el orquestador use mucho a un agente no lo hace mejor, porque cuenta la proporción de aciertos y no el número. Un
agente nuevo no entra en el sorteo hasta tener tres ejecuciones; las consigue si el orquestador lo nombra o, en los roles de lectura, con su
turno en las peticiones por rol.

### Cuándo se podría activar

Las tres condiciones a la vez, y con tu permiso:

- 30 elecciones o más en peticiones por rol;
- una seguridad media por encima de 0,7: si no, no hay nada que elegir;
- resultados al coincidir no peores que al no coincidir, y tiempos previstos con entre 40 y 60 % de acierto.

Se apagaría dejando de mandar por rol; no hay estado que deshacer.

## Qué recomendar al orquestador (#795)

El orquestador ya recibe al elegir: resultados, verificados, gasto, tiempo, cuotas y las reglas de `idu_do`. Esto es lo que respaldan los
datos, y lo que no:

| Recomendación | Respaldo |
| --- | --- |
| Hacer a mano lo pequeño y claro | Un encargo a work tarda 10 min de mediana (p90 30) y el 73 % del tiempo de los turnos medidos fue esperar a un agente |
| Delegar en paralelo lo independiente | Solo esa espera se solapa; en serie, cada encargo suma entero |
| Pruebas dirigidas y la suite una vez al final | Medido: la suite repetida costó 7.382 s |
| Explorar antes | Sin dato comparable: explore tarda 3 min de mediana, pero no se sabe cuánto ahorra después |
| Reutilizar lo verificado | El 31 % de lo que entra al contexto se había leído antes de una compactación, como mucho |
| Escalar a otro modelo | Sin dato: 29 de 185 ejecuciones no terminaron, casi siempre por la CLI o la cuenta |

No se añadió ningún consejo automático: el catálogo ya dice en una línea cuándo hacer a mano y cuándo delegar, y más texto fijo costaría
en cada petición. Lo que falta es el dato que se empieza a guardar ahora: cuánto paró cada ejecución al orquestador (`waited`).

## Auditorías

PODA habría pedido auditar un trabajo cuando toca código delicado (permisos, credenciales, procesos, borrados, migraciones), cuando cambia cinco
archivos de código o más sin otro agente escribiendo a la vez, o cuando quedó a medias. En lo demás bastan las pruebas y la lectura del
orquestador. No es obligatorio en ningún caso.

| Auditor | Con problemas | Limpias | Sin conclusión | Otras | Sin arrancar o cortadas |
| --- | ---: | ---: | ---: | ---: | ---: |
| audit-1 (Codex) | 2 | 0 | 2 | 8 | 1 |
| audit-3 (Antigravity) | 1 | 0 | 2 | 0 | 1 |
| audit-2 (Antigravity) | 0 | 0 | 0 | 0 | 3 |

- **La causa de audit-2 (2026-12-24)**: ni el modelo ni la cuenta. En solo lectura, Antigravity pide permiso para usar la consola y el puente de PODA
  contestaba «cancelado», que la CLI entiende como el fin del turno: se quedaba esperando para siempre. Afectaba a todos los agentes de
  Antigravity que solo leen. La primera corrida real ya no se colgó, pero terminó sin escribir nada: Antigravity acaba el turno cuando se le niega
  una herramienta. Ahora el puente le pide, dos veces como mucho, que conteste con lo que pueda leer. La segunda corrida real pasó: 56 s, la orden
  negada no se ejecutó, el archivo de prueba no apareció y contestó entero. La pausa de audit-2 se quitó ese día.
- **audit-2 y audit-3**: sus fallos son de ejecución. audit-2 no arrancó una vez, otra agotó el tiempo sin actividad y otra la detuvo el
  orquestador; audit-3 quedó a medias tres veces y una dio un error de protocolo. Las dos usan Antigravity. No dicen nada de cómo revisan, y
  por eso su columna va aparte. Hoy conviene pedir auditorías a audit-1.
- «Otras» son revisiones que no trataban de un cambio o que no dijeron su conclusión.
- **Falsos positivos**: PODA no puede verlos. Lo más cercano es si los archivos señalados se tocaron después; se guarda desde ahora.

## Qué separa el aprendizaje y qué no

| Dimensión | Estado |
| --- | --- |
| Rol, CLI, modelo, forma de contar los tokens | Se separan |
| Proveedor | Solo en los costos |
| Tiempo que paró al orquestador, y si fue él solo | Se guarda y se muestra |
| Agente nuevo | Tres ejecuciones antes de opinar de él |
| Datos antiguos | Ventana de 30 días; pesan la mitad cada 15 |
| Riesgo de la tarea, versión de la CLI, tiempo al primer token | **No se separan** |
| Costo de la revisión de cada trabajo | Se ve en costos y en el comparador; no entra en la elección |

No se añaden las que faltan por ahora: 153 de 166 trabajos no tienen comprobación, y partir una muestra así en más grupos dejaría a casi todos sin
datos. Primero hacen falta trabajos comprobados.

## Proveedores

Mismo modelo (`deepseek-v4.1-flash-1214`), misma CLI y mismo esfuerzo; tareas distintas, así que no miden cuál es mejor.

| | OpenDesign (work-1, work-2, explore-1, audit-5) | Vercel (work-3, explore-3, icon-2) |
| --- | --- | --- |
| Empieza a responder (mediana / p95) | 2,9 / 4,5 s | 1,1 / 1,8 s |
| Escribe (mediana) | 280 tokens/s | 240 tokens/s |
| Petición entera (mediana) | 134 tokens/s | 156 tokens/s |
| Bien | work-1: 40 de 44 | work-3: 40 de 40 |

- La mayoría de peticiones son cortas, así que empezar antes gana a escribir más deprisa. En respuestas largas es al revés.
- Los 28 tokens/s vistos en Vercel existieron, en el 1 % de las peticiones. No es motivo para apartar work-3, que sigue activo.
- work-2 trabajó dos veces con un suplente (Pi con `deepseek-v4.1-flash`), porque su CLI no arrancó. PODA lo dice en la respuesta, y el
  aprendizaje separa sus resultados por modelo y CLI.
- Command Code, OpenCode gratuito y varias de Antigravity tienen menos de tres ejecuciones: sin datos para compararlas.

## Arquitectura del historial y Rust

Prueba con registros inventados (`scripts/poda-bench/history-bench.mjs`), tiempo mediano de una consulta:

| Registros | Hoy, TypeScript | Resumen incremental, TypeScript | SQLite |
| ---: | ---: | ---: | ---: |
| 1.000 | 3,2 ms | 0,04 ms | 0,5 ms |
| 10.000 | 11,9 ms | 0,3 ms | 6,7 ms |
| 100.000 | 11,8 ms | 0,6 ms | 10,4 ms |
| 1.000.000 | 11,9 ms | 1,7 ms | 29,1 ms |

- El de hoy no crece porque solo leía el final del archivo, y ahí había un **error real**: 2 MB son unos 12 días, y el aprendizaje dice mirar
  30. Ahora lee 8 MB, que al ritmo actual (350 registros diarios de medio KB) cubren el mes.
- **No hace falta Rust, Go ni una base de datos.** Una consulta de 12 ms ocurre cuando alguien escribe `/aprendizaje`; lo que ocurre en cada
  delegación cuesta 0,25 ms. Un turno dura minutos. Cambiar de lenguaje no acortaría ninguno.
- **Si el historial creciera diez veces**: primero el resumen incremental en TypeScript, que se actualiza al terminar cada ejecución y se
  puede reconstruir entero (4,2 s con un millón). SQLite salió peor y ocupa 239 MB. Rust, Go y Blood se compararían después, con el mismo
  banco de pruebas y solo si ese resumen no bastara.
