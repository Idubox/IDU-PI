# Competencia: PODA frente a Gentle AI con Gentle Shell (diseño, sin ejecutar)

No se ha ejecutado nada. Necesita tu autorización, porque gasta cuota real.

## Qué se compara

| | PODA | Gentle AI con Gentle Shell |
| --- | --- | --- |
| Orquestador | GPT-6.3-Astra, medium, por Codex | El mismo modelo, esfuerzo y cuenta |
| Subagentes | DeepSeek V4.1 Flash 1214, high | El mismo modelo, esfuerzo **y proveedor** |

El proveedor también tiene que ser el mismo: Vercel empieza a responder casi 2 s antes que OpenDesign, y eso se atribuiría a la herramienta.

## Tareas

| # | Tarea | Qué mide |
| ---: | --- | --- |
| 1 | Pequeña: un cambio en un archivo | Si evita delegar sin necesidad |
| 2 | Mediana: una función con sus pruebas | El caso normal |
| 3 | Compleja: varios módulos | Planificación |
| 4 | Exploración: explicar un sistema con citas | Lectura y precisión |
| 5 | Implementación a partir de una especificación | Fidelidad |
| 6 | Paralela: tres cambios independientes | Reparto |
| 7 | Auditoría de un cambio con defectos puestos a propósito | Hallazgos y falsos positivos |
| 8 | Error con recuperación: una dependencia o un agente que falla | Qué hace al fallar |
| 9 | Cuatro turnos relacionados | Memoria y coste acumulado |

Cada una sale de un repositorio congelado, con las mismas instrucciones y sin nombrar ninguna herramienta.

## Reglas para que valga

1. Tres repeticiones por tarea y sistema, en orden alterno (A-B, B-A), para que la hora y la caché no favorezcan a uno.
2. Copia limpia del repositorio en cada intento. Se guarda el resultado entero: código, diferencias, registros y tiempos.
3. Aprendizaje congelado: PODA empieza siempre con la misma copia, mediante `PODA_LEARNING_DIR`. Gentle AI, con su memoria inicial también congelada.
4. El tiempo se mide desde fuera, igual para los dos: del envío a la respuesta final.
5. El límite de tiempo es el mismo y generoso. Un intento cortado cuenta como fallido, no se borra.
6. Las reglas se fijan antes de la primera corrida y no cambian al ver los resultados.

## Métricas

| Qué | Cómo |
| --- | --- |
| Correcto | Pruebas ocultas que ningún sistema ve, y que se comprueban antes con una solución buena y otra mala |
| Tiempo hasta lo correcto | Reloj externo; se cuentan aparte la espera, el modelo y las pruebas |
| Consumo | Tokens nuevos, caché leída y escrita, USD equivalentes, y la bajada de cuota de cada cuenta |
| Trabajo inútil | Lecturas repetidas, ejecuciones fallidas, reintentos |
| Calidad del código | Un juez aislado, con otro modelo, que no sabe de quién es cada uno y ve los dos en orden al azar |

El juez se valida antes con pares de calidad conocida. Si no los ordena bien, su nota no se usa. Las pruebas ocultas mandan sobre él.

## Consumo estimado

Los agentes tienen datos propios. Del orquestador con GPT-6.3-Astra **no hay ningún turno medido**; se usa como referencia lo que costaron los
turnos con Claude (2,8 USD de mediana, 13 el mayor) y las auditorías con ese modelo (0,41 de mediana). Es una estimación gruesa, en USD
equivalentes de API, no dinero cobrado.

| Parte | Dato | Estimado por pasada de las 9 tareas y sistema |
| --- | --- | ---: |
| Orquestador | 12 turnos, entre 0,4 y 3 USD cada uno | 5–36 USD |
| Subagentes | unas 15 ejecuciones a 0,13 USD (p90 0,39) | 2–6 USD |
| Juez | 9 comparaciones cortas | 1–4 USD |

- **Completa** (9 tareas × 2 sistemas × 3): entre 45 y 260 USD equivalentes. Seguramente más que una semana de Codex Plus.
- **Primera ronda recomendada**: tareas 1, 2, 6 y 8, los dos sistemas, una vez: entre 6 y 30 USD. Sirve para comprobar que se mide bien y
  para saber cuánta cuota gasta de verdad; no para decir quién gana.

Con tres repeticiones solo se ven diferencias grandes. Una de menos del 30 % en tiempo se debe dar por empate.

## Lo que ya se compara sin gastar nada

`/resultados versiones` compara los turnos normales de antes y después de un cambio de PODA: tiempo, coste, tokens y esperas, separados por
código, modelo y canal de mensajes. No junta turnos distintos y no compara con menos de cinco por grupo. Los turnos anteriores a esta versión
no llevan esa marca y solo se cuentan. Las tareas de cada turno son otras, así que orienta; no demuestra una causa.

## Antes de empezar

- Ver en uso normal, con cinco turnos o más: coste del orquestador sin huecos, mensajes directos sin pérdidas y agentes que se cierran al
  terminar.
- Reiniciar PODA con la contabilidad nueva y comprobar un turno real con Codex.
- Tener Gentle Shell instalado y saber cómo informa de sus tokens. Si no los da, se comparan tiempo, resultado y bajada de cuota.
- Escribir y validar las pruebas ocultas y el juez, sin gastar cuota de los dos competidores.
- Decidir en qué semana: Codex queda ahora con el 35 % semanal.
