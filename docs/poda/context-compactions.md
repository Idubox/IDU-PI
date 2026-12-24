# Compactaciones y recuperación del contexto (#795, C4)

**Estado: medición en sombra.** No se cambió cuándo ni cómo se compacta. Compacta Claude Code; PODA solo lo mide después.

## Cómo se mide

```
node scripts/poda-bench/compaction-cost.mjs <transcripción.jsonl> [turno|all] [salida.json] [--rates entrada,salida,lectura,escritura]
```

Lee la transcripción que Claude Code ya guarda. No llama a modelos ni a la red. La salida solo tiene cifras y nombres de herramientas: ni textos ni
rutas. Prueba: `test/compaction-cost.test.ts`, con transcripciones inventadas.

## Resultado: 19 compactaciones de una conversación real de 28 turnos

| | Mediana | Rango |
| --- | ---: | ---: |
| Contexto antes | 364.000 tokens | 345.000–373.000 |
| Contexto después | 26.000 tokens | 14.000–50.000 |
| Pausa | 73 s | 43–153 s (25 min en total) |
| Tiempo hasta volver a actuar | 7 s | 1–154 s |
| Tokens releídos después, como mucho | 112.000 (estimado) | 5.000–233.000 |

**Qué se vuelve a leer.** 759 lecturas de archivos que ya se habían visto antes de compactar:

| Clase | Lecturas | Qué significa |
| --- | ---: | --- |
| Idéntica | 110 (14 %) | Volvió el mismo contenido: solo la compactación la hizo necesaria |
| Cambiada | 88 (12 %) | La misma pregunta con otra respuesta: había que leerla igual |
| Otra parte | 561 (74 %) | El mismo archivo por otras líneas u otra búsqueda: puede ser nuevo para el orquestador |

**¿Compensa?** A precio de lista, las 19 ahorraron unos **13,9 USD equivalentes netos**, pero en **6 de 19** el resultado fue negativo. El beneficio
depende sobre todo de cuánto trabajo queda después: compactar cerca del final de un encargo no se amortiza.

Esa cifra tiene dos sesgos contrarios: sin compactar, el contexto podía haber llegado a su tope (el ahorro es un máximo), y se cargan todas las
relecturas a la compactación aunque parte se habría hecho igual (el costo también es un máximo).

**Requisitos perdidos: desconocido.** La transcripción no lo muestra y no se infiere.

## Comparación con otras dos políticas, simulada

| Política | Tokens que no se arrastran | Lo que cuesta | Conclusión |
| --- | ---: | --- | --- |
| Historial actual | — | 19 resúmenes | Referencia |
| Ocultar resultados viejos (quedan 20) | 114 M | 220 relecturas darían con algo oculto. Cambia el principio de la conversación, así que hay que escribir la caché otra vez: cuánto, sin dato | Prometedora, sin demostrar |
| Resumir a mitad del contexto | 90 M (unos 18 USD) | 38 resúmenes en vez de 19. Cada uno de más cuesta hasta 1,35 USD y 73 s | No compensa con estos datos |

La calidad de ambas es **desconocida**: una simulación sobre cifras no dice qué olvidaría el modelo.

## Qué haría falta para cambiar algo

Un experimento con las mismas tareas y juez, con y sin ocultar resultados, midiendo la caché escrita y los requisitos cumplidos. Consume cuota:
queda preparado como idea y no autorizado. Mientras tanto, lo que sí ayuda sin riesgo es leer por tramos: entre el 55 y el 65 % de lo que llena el
contexto son lecturas de archivos.

## Recuperación tras un cierre o una desconexión: diseño

Tres cosas distintas, que no se recuperan igual:

| Qué | Dónde vive hoy | Al cerrar PODA | Cómo se recupera |
| --- | --- | --- | --- |
| Sesión del modelo | La guarda cada CLI; PODA conserva su identificador | Se conserva | Se reanuda. Si la CLI no puede, PODA empieza otra y lo dice |
| Estado de la tarea | Conversación de PODA, historial de delegaciones, git y `docs/poda/pending-work.md` | Se conserva lo ya escrito | Se lee; no depende de la memoria del modelo |
| Proceso local | Registro de cada ejecución, con pid y hora de arranque | Se cierra lo que PODA prueba que es suyo | No se recupera: se comprueba qué dejó y se repite solo lo que falte |

Al volver, antes de repetir nada:

1. **Objetivo y restricciones**: el último mensaje del usuario, literal, no un resumen.
2. **Efectos**: `git status` y `git log`, y el estado de cada ejecución. Un encargo cuyo final no consta se trata como **desconocido**, no como
   fallido: primero se mira si sus archivos están cambiados.
3. **Gastos**: el historial ya los tiene por ejecución; no se vuelven a sumar.
4. **Aprobaciones**: valen las que están en mensajes del usuario. Un resumen o la salida de una herramienta no autorizan nada.
5. **Comprobaciones**: una prueba pasada antes de un cambio posterior ya no cuenta.

Lo que no se puede repetir a ciegas (publicar, borrar, comentar en GitHub, enviar un mensaje) se comprueba primero en su destino. Un mensaje sin
confirmar ya sigue esta regla: PODA lo conserva y no lo reenvía (`live-messages.md`).

**Decisión:** no hace falta un almacén nuevo ni un servicio residente. Lo que falta es solo una ayuda al volver, y queda en pendientes: que PODA
muestre las ejecuciones sin final conocido de la conversación que se reanuda.
