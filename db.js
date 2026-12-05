// ================================================================
// DB.JS — Capa de datos: Supabase queries + migración
// ================================================================

const DB = (() => {

    let supabase = null;
    let userId   = null;

    // ----------------------------------------------------------------
    // INIT — conectar con Supabase
    // ----------------------------------------------------------------
    function inicializar() {
        supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON, {
            auth: {
                // Persiste la sesion en localStorage entre recargas
                persistSession:    true,
                // Detecta automaticamente el token del magic link en la URL
                detectSessionInUrl: true,
                // Refresca el token automaticamente antes de que expire
                autoRefreshToken:  true,
                // PKCE es inmune a scanners de email que consumen el token
                // antes de que el usuario abra el link (problema comun en movil)
                flowType:          'pkce',
            }
        });
    }

    function setUserId(id) { userId = id; }
    function getClient()   { return supabase; }

    // ----------------------------------------------------------------
    // Todas las filas de una consulta, de a páginas.
    //
    // PostgREST devuelve como máximo 1000 filas por pedido y lo hace en
    // silencio: sin error, la respuesta simplemente se corta. Las consultas
    // que barren la historia entera (meses, evolución, ritmo histórico)
    // ordenan por mes, así que al pasar las 1000 filas se perdían justo los
    // meses más recientes — el gráfico de ritmo dejaba de mostrar el mes
    // en curso o lo dibujaba con una parte de sus filas.
    // `construir` arma la consulta de nuevo en cada página; tiene que traer
    // un orden total (por eso el desempate por id) para que las páginas no
    // se pisen ni salteen filas.
    // ----------------------------------------------------------------
    const TAM_PAGINA = 1000;

    async function traerTodas(construir) {
        const filas = [];
        for (let desde = 0; ; desde += TAM_PAGINA) {
            const { data, error } = await construir().range(desde, desde + TAM_PAGINA - 1);
            if (error) throw error;
            filas.push(...data);
            if (data.length < TAM_PAGINA) return filas;
        }
    }

    // ----------------------------------------------------------------
    // AUTH — Magic Link
    // ----------------------------------------------------------------
    async function loginConGoogle() {
        const { error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: window.location.origin },
        });
        if (error) throw error;
    }

    async function enviarMagicLink(email) {
        const { error } = await supabase.auth.signInWithOtp({
            email,
            options: {
                // Usar origin (sin path/hash) para evitar loops de redireccion
                emailRedirectTo: window.location.origin,
            },
        });
        if (error) throw error;
    }

    async function obtenerSesion() {
        const { data: { session } } = await supabase.auth.getSession();
        return session;
    }

    function escucharCambiosAuth(callback) {
        supabase.auth.onAuthStateChange((_event, session) => {
            callback(session);
        });
    }

    async function cerrarSesion() {
        await supabase.auth.signOut();
    }

    // ----------------------------------------------------------------
    // MESES DISPONIBLES
    // ----------------------------------------------------------------
    async function obtenerMeses() {
        const data = await traerTodas(() => supabase
            .from('movimientos')
            .select('mes_periodo')
            .eq('user_id', userId)
            .order('mes_periodo', { ascending: false })
            .order('id',          { ascending: true }));

        // Deduplicar
        const unicos = [...new Set(data.map(r => r.mes_periodo))];
        return unicos;
    }

    // ----------------------------------------------------------------
    // KPIs del mes
    // "Total consumo" = SÓLO consumos, igual que el "En pesos" del banco:
    // los créditos y reintegros NO se restan del total, se informan aparte.
    // (Antes se restaban y el KPI nunca coincidía con el homebanking.)
    // ----------------------------------------------------------------
    async function obtenerKPIs(mesPeriodo) {
        const { data, error } = await supabase
            .from('movimientos')
            .select('monto_ars, monto_usd, es_reintegro, cuota_actual')
            .eq('user_id', userId)
            .eq('mes_periodo', mesPeriodo);

        if (error) throw error;

        let totalARS = 0;
        let totalUSD = 0;
        let creditosARS = 0;
        let creditosUSD = 0;
        // Arrastre vs consumo nuevo: en un resumen típico el grueso del total
        // son cuotas de compras viejas, no gastos del ciclo.
        let cuotasARS = 0;
        let cicloARS  = 0;

        data.forEach(m => {
            const ars = m.monto_ars != null ? parseFloat(m.monto_ars) : 0;
            const usd = m.monto_usd != null ? parseFloat(m.monto_usd) : 0;

            // Un crédito puede venir marcado con es_reintegro o simplemente
            // con monto negativo, según el formato de origen.
            if (m.es_reintegro || ars < 0 || usd < 0) {
                creditosARS += ars;
                creditosUSD += usd;
            } else {
                totalARS += ars;
                totalUSD += usd;
                // cuota_actual > 1 ⇒ la compra es de un ciclo anterior. La
                // cuota 1 se cuenta como consumo del ciclo, que es cuando
                // efectivamente se compró.
                if (m.cuota_actual > 1) cuotasARS += ars;
                else                    cicloARS  += ars;
            }
        });

        return {
            totalARS,
            totalUSD,
            // Negativos (o 0). Sumarlos al total da el neto a pagar.
            creditosARS,
            creditosUSD,
            netoARS: totalARS + creditosARS,
            netoUSD: totalUSD + creditosUSD,
            cuotasARS,
            cicloARS,
            cantidadMovimientos: data.length,
        };
    }

    // ----------------------------------------------------------------
    // DISTRIBUCIÓN POR CATEGORÍA (para donut)
    // ----------------------------------------------------------------
    async function obtenerDistribucion(mesPeriodo) {
        const { data, error } = await supabase
            .from('movimientos')
            .select('categoria, monto_ars, monto_usd')
            .eq('user_id', userId)
            .eq('mes_periodo', mesPeriodo)
            .eq('es_reintegro', false);

        if (error) throw error;

        const mapa = {};
        data.forEach(m => {
            const cat = m.categoria || 'A Clasificar';
            if (!mapa[cat]) mapa[cat] = 0;
            if (m.monto_ars) mapa[cat] += parseFloat(m.monto_ars);
            // USD se omite en el donut ARS (se puede agregar conversión luego)
        });

        return Object.entries(mapa)
            .map(([categoria, total]) => ({ categoria, total }))
            .filter(r => r.total > 0)
            .sort((a, b) => b.total - a.total);
    }

    // ----------------------------------------------------------------
    // TOP 10 COMERCIOS (para barras)
    // ----------------------------------------------------------------
    async function obtenerTop10(mesPeriodo) {
        const { data, error } = await supabase
            .from('movimientos')
            .select('comercio, comercio_crudo, monto_ars')
            .eq('user_id', userId)
            .eq('mes_periodo', mesPeriodo)
            .eq('es_reintegro', false)
            .not('monto_ars', 'is', null);

        if (error) throw error;

        const mapa = {};
        data.forEach(m => {
            const nombre = m.comercio || m.comercio_crudo;
            if (!mapa[nombre]) mapa[nombre] = 0;
            mapa[nombre] += parseFloat(m.monto_ars);
        });

        return Object.entries(mapa)
            .map(([comercio, total]) => ({ comercio, total }))
            .sort((a, b) => b.total - a.total)
            .slice(0, 10);
    }

    // ----------------------------------------------------------------
    // EVOLUCIÓN HISTÓRICA (para línea)
    // Total por mes de todos los meses disponibles
    // ----------------------------------------------------------------
    async function obtenerEvolucion() {
        const data = await traerTodas(() => supabase
            .from('movimientos')
            .select('mes_periodo, monto_ars, categoria')
            .eq('user_id', userId)
            .eq('es_reintegro', false)
            .not('monto_ars', 'is', null)
            .gt('monto_ars', 0)
            .order('mes_periodo', { ascending: true })
            .order('id',          { ascending: true }));

        // Agrupa: { '2026-03': { 'Supermercado': 70000, 'Comida': 30000, ... } }
        const datos = {};
        const periodosSet = new Set();

        data.forEach(m => {
            const p   = m.mes_periodo;
            const cat = m.categoria || 'A Clasificar';
            periodosSet.add(p);
            if (!datos[p])      datos[p] = {};
            if (!datos[p][cat]) datos[p][cat] = 0;
            datos[p][cat] += parseFloat(m.monto_ars);
        });

        return {
            periodos: [...periodosSet].sort(),
            datos,
        };
    }

    // ----------------------------------------------------------------
    // CUOTAS PENDIENTES del mes
    // ----------------------------------------------------------------
    async function obtenerCuotas(mesPeriodo) {
        const { data, error } = await supabase
            .from('movimientos')
            .select('comercio, comercio_crudo, cuota_actual, cuota_total, monto_ars')
            .eq('user_id', userId)
            .eq('mes_periodo', mesPeriodo)
            .not('cuota_actual', 'is', null)
            .order('monto_ars', { ascending: false });

        if (error) throw error;

        return data.map(m => ({
            comercio:    m.comercio || m.comercio_crudo,
            cuota:       `${m.cuota_actual}/${m.cuota_total}`,
            monto:       parseFloat(m.monto_ars),
        }));
    }

    // ----------------------------------------------------------------
    // EXTRACTO COMPLETO DEL MES (tabla cronológica)
    // ----------------------------------------------------------------
    async function obtenerExtracto(mesPeriodo) {
        const { data, error } = await supabase
            .from('movimientos')
            .select('fecha, comercio, comercio_crudo, categoria, monto_ars, monto_usd, es_reintegro, cuota_actual, cuota_total')
            .eq('user_id', userId)
            .eq('mes_periodo', mesPeriodo)
            .order('fecha', { ascending: false })
            .order('id',    { ascending: false });

        if (error) throw error;
        return data;
    }

    // ----------------------------------------------------------------
    // RITMO DE GASTO — este ciclo contra otro, a la misma altura
    //
    // Compara TODO el consumo facturado, cuotas incluidas. Se las había
    // dejado afuera por ser un peso fijo de compras viejas, pero eso hacía
    // que un mes cargado de cuotas (agosto: 11) pareciera más barato que uno
    // con pocas. Una cuota arrastrada (cuota > 1) lleva la fecha de la
    // compra original, así que no se puede cortar por día: cuenta entera en
    // el mes que la factura, en los dos modos. Los créditos siguen afuera.
    //
    // El corte es por DÍA DEL CICLO, no por fecha calendario: si hoy es el
    // día 15 del ciclo, se suman los primeros 15 días de cada uno. Si el
    // mes elegido ya cerró se comparan los ciclos completos (28 vs 28).
    //
    // Por defecto la base es el ciclo inmediatamente anterior, sacado del
    // calendario y no de la lista de meses con datos; si ese ciclo nunca se
    // importó se cae al mes con datos más reciente en vez de comparar
    // contra cero y cantar un -100%. Pasando `mesComparacion` se compara
    // contra cualquier otro mes cargado.
    //
    // `modo` elige la vara de la base:
    //  - 'dia'   (default) la base se corta al mismo día del ciclo.
    //  - 'total' la base es su ciclo COMPLETO: "cuánto llevo de lo que gasté
    //    en todo septiembre". El mes activo se sigue cortando a hoy.
    // Con el mes activo ya cerrado, 'total' compara los dos ciclos enteros y
    // 'dia' los corta al día que va hoy el ciclo en curso.
    //
    // Las filas se cuentan sólo dentro de [inicio del ciclo, corte): sin el
    // límite inferior, un mes que por error guardó movimientos de ciclos
    // anteriores los sumaba todos como si fueran de sus primeros días.
    // ----------------------------------------------------------------
    async function obtenerRitmo(mesPeriodo, mesComparacion, modo = 'dia') {
        if (typeof Ciclos === 'undefined') return null;

        const cierre = Ciclos.cierreDePeriodo(mesPeriodo);
        if (!cierre) return null;

        // Sin mes elegido se compara contra el ciclo inmediatamente anterior:
        // un ciclo es [cierre_previo, cierre), así que el anterior cierra
        // exactamente donde arranca este. Con mesComparacion se apunta a
        // cualquier otro mes ya cargado (julio contra septiembre, etc.).
        const cierreBase = mesComparacion
            ? Ciclos.cierreDePeriodo(mesComparacion)
            : Ciclos.rangoDe(cierre).desde;
        if (!cierreBase) return null;

        const mesBase = Ciclos.periodoDe(Ciclos.rangoDe(cierreBase).desde);
        if (!mesBase || mesBase === mesPeriodo) return null;

        const diaPropio  = Ciclos.diaDelCiclo(cierre);
        if (diaPropio < 1) return null;         // ciclo futuro: nada que comparar
        // Los ciclos miden 28 o 35 días, así que "cerrado" es haber llegado
        // al largo de ESTE ciclo, no a un número fijo.
        const largoPropio = Ciclos.diasDelCiclo(cierre);
        const enCurso     = diaPropio < largoPropio;

        // Día de corte. Con el mes activo abierto es su día de hoy. Con el
        // mes activo cerrado, 'dia' corta los dos ciclos en el día que va
        // hoy el ciclo en curso ("al día 3, septiembre llevaba…"), para que
        // el modo signifique algo distinto de 'total', que los compara
        // enteros. El día de cierre cierreVigente() da el último día: completo.
        const dia = enCurso || modo === 'total'
            ? diaPropio
            : Ciclos.diaDelCiclo(Ciclos.cierreVigente()) || largoPropio;

        const corteActual = Ciclos.corteDelCiclo(cierre, dia);
        // 'total' toma la base entera, sea de 28 o de 35 días.
        const corteBase   = modo === 'total'
            ? Ciclos.rangoDe(cierreBase).hasta
            : Ciclos.corteDelCiclo(cierreBase, dia);
        const inicioActual = Ciclos.rangoDe(cierre).desde;
        const inicioBase   = Ciclos.rangoDe(cierreBase).desde;

        const { data, error } = await supabase
            .from('movimientos')
            .select('mes_periodo, fecha, monto_ars, monto_usd, es_reintegro, cuota_actual')
            .eq('user_id', userId)
            .in('mes_periodo', [mesPeriodo, mesBase]);

        if (error) throw error;

        // Si el ciclo anterior nunca se importó, el panel desaparecería justo
        // cuando todavía hay con qué comparar. Se cae al mes con datos más
        // reciente anterior a este. Sólo se hace en el caso automático, así
        // que no puede recursar más de una vez.
        if (!mesComparacion && !data.some(m => m.mes_periodo === mesBase)) {
            const { data: previos } = await supabase
                .from('movimientos')
                .select('mes_periodo')
                .eq('user_id', userId)
                .lt('mes_periodo', mesPeriodo)
                .order('mes_periodo', { ascending: false })
                .limit(1);

            if (previos && previos.length) {
                return obtenerRitmo(mesPeriodo, previos[0].mes_periodo, modo);
            }
        }

        // `fecha` es 'YYYY-MM-DD', así que la comparación de strings ordena
        // igual que la de fechas y evita construir un Date por fila.
        // Un solo recorrido devuelve las tres medidas del tramo: pesos,
        // dólares y cantidad de movimientos. Las tres usan el mismo filtro
        // —consumo facturado con cuotas, sin créditos— para que el
        // porcentaje signifique lo mismo en los tres KPIs.
        const medir = (mes, inicio, corte) => data.reduce((acc, m) => {
            if (m.mes_periodo !== mes) return acc;

            const ars = m.monto_ars != null ? parseFloat(m.monto_ars) : 0;
            const usd = m.monto_usd != null ? parseFloat(m.monto_usd) : 0;

            if (m.es_reintegro || ars < 0 || usd < 0) return acc;   // créditos afuera
            // Cuota arrastrada: su fecha es la de la compra original, así
            // que entra entera sin mirar el corte del día.
            if (!(m.cuota_actual > 1)) {
                if (!m.fecha || m.fecha >= corte)     return acc;   // ese día aún no llegó
                if (m.fecha < inicio)                 return acc;   // de otro ciclo
            }

            acc.ars += ars;
            acc.usd += usd;
            acc.movimientos += 1;
            return acc;
        }, { ars: 0, usd: 0, movimientos: 0 });

        const a = medir(mesPeriodo, inicioActual, corteActual);
        const b = medir(mesBase,    inicioBase,   corteBase);

        // Sin base no hay porcentaje: se informa sólo la diferencia absoluta.
        const variacion = (ahora, antes) => ({
            actual:   ahora,
            anterior: antes,
            delta:    ahora - antes,
            pct:      antes > 0 ? ((ahora - antes) / antes) * 100 : null,
        });

        return {
            mesPeriodo,
            mesComparacion: mesBase,
            hayComparacion: data.some(m => m.mes_periodo === mesBase),
            enCurso,
            modo,
            dia,
            diasCiclo:   largoPropio,
            // Campos planos de pesos: los consume el panel de ritmo, que ya
            // estaba escrito contra ellos.
            actual:   a.ars,
            anterior: b.ars,
            delta:    a.ars - b.ars,
            pct:      b.ars > 0 ? ((a.ars - b.ars) / b.ars) * 100 : null,
            // Las otras dos medidas, para las notas de los KPI de USD y de
            // cantidad de movimientos.
            usd:          variacion(a.usd, b.usd),
            movimientos:  variacion(a.movimientos, b.movimientos),
        };
    }

    // ----------------------------------------------------------------
    // RITMO HISTÓRICO — todos los ciclos medidos a la misma altura
    //
    // Generaliza obtenerRitmo() a la historia entera: si hoy es el día 19
    // del ciclo, devuelve cuánto llevaba gastado cada mes a SU día 19. Eso
    // es lo que hace comparable el mes en curso, que va por la mitad, con
    // los que ya cerraron — graficar el total cerrado contra un mes a medio
    // andar es la comparación tramposa que este panel existe para evitar.
    //
    // Entra al payload del dashboard porque el panel de evolución muestra
    // esta vista como principal. Es la segunda consulta que barre la
    // historia entera (la otra es obtenerEvolucion), lo cual es aceptable
    // en un dashboard personal de una decena de meses; si la historia
    // creciera, las dos deberían pasar a una vista agregada en Postgres.
    // ----------------------------------------------------------------
    async function obtenerRitmoHistorico(mesActivo) {
        if (typeof Ciclos === 'undefined') return null;

        const cierreActivo = Ciclos.cierreDePeriodo(mesActivo);
        if (!cierreActivo) return null;

        const dia = Ciclos.diaDelCiclo(cierreActivo);
        if (dia < 1) return null;
        const largo   = Ciclos.diasDelCiclo(cierreActivo);
        const enCurso = dia < largo;

        const data = await traerTodas(() => supabase
            .from('movimientos')
            .select('mes_periodo, fecha, monto_ars, es_reintegro, cuota_actual')
            .eq('user_id', userId)
            .order('mes_periodo', { ascending: true })
            .order('id',          { ascending: true }));

        // Cada ciclo tiene su propio corte, `dia` días después de su inicio.
        // Con el mes activo cerrado se comparan ciclos completos: cortar
        // todos en el largo del activo dejaría afuera la última semana de
        // los de 35 días cuando el activo mide 28.
        // Se cachea por mes para no recalcular el calendario fila por fila.
        // `completo` es la otra vista del gráfico: el consumo del mes entero,
        // sin corte por fecha, con el mismo criterio que el KPI (totalARS)
        // para que la barra cuadre con el número grande del mes. Sin el
        // corte entran también los impuestos fechados el día del cierre que
        // trae el PDF. El mes activo, si está abierto, va con lo que lleva.
        const cortes   = {};
        const acum     = {};
        const completo = {};

        data.forEach(m => {
            const mes = m.mes_periodo;
            if (!(mes in cortes)) {
                const c     = Ciclos.cierreDePeriodo(mes);
                cortes[mes] = c
                    ? { inicio: Ciclos.rangoDe(c).desde,
                        corte:  enCurso ? Ciclos.corteDelCiclo(c, dia) : Ciclos.rangoDe(c).hasta }
                    : null;
                acum[mes]     = 0;
                completo[mes] = 0;
            }
            if (!cortes[mes]) return;

            const ars = m.monto_ars != null ? parseFloat(m.monto_ars) : 0;
            if (m.es_reintegro || ars < 0)    return;   // créditos afuera
            completo[mes] += ars;
            // Cuotas arrastradas: enteras, sin corte (ver obtenerRitmo)
            if (!(m.cuota_actual > 1)) {
                if (!m.fecha || m.fecha >= cortes[mes].corte) return;
                if (m.fecha < cortes[mes].inicio) return;   // de otro ciclo
            }
            acum[mes] += ars;
        });

        const base         = acum[mesActivo]     || 0;
        const baseCompleto = completo[mesActivo] || 0;

        return {
            mesActivo,
            dia,
            diasCiclo: largo,
            enCurso,
            base,
            meses: Object.keys(acum).sort().map(mes => ({
                mes,
                total:    acum[mes],
                esActivo: mes === mesActivo,
                // Variación del mes activo CONTRA este: negativa = gastando menos.
                delta:    base - acum[mes],
                pct:      acum[mes] > 0 ? ((base - acum[mes]) / acum[mes]) * 100 : null,
                // Lo mismo con cada ciclo entero
                totalCompleto: completo[mes],
                deltaCompleto: baseCompleto - completo[mes],
                pctCompleto:   completo[mes] > 0
                    ? ((baseCompleto - completo[mes]) / completo[mes]) * 100 : null,
            })),
            baseCompleto,
        };
    }

    // ----------------------------------------------------------------
    // OBTENER TODOS LOS DATOS DEL DASHBOARD en paralelo
    // ----------------------------------------------------------------
    // `modoRitmo` ('dia' | 'total') es la vara del panel de ritmo; ver obtenerRitmo().
    async function obtenerDatosDashboard(mesPeriodo, modoRitmo = 'dia') {
        const [meses, kpis, distribucion, top10, evolucion, cuotas, extracto, categorias,
               ritmo, ritmoHistorico] =
            await Promise.all([
                obtenerMeses(),
                obtenerKPIs(mesPeriodo),
                obtenerDistribucion(mesPeriodo),
                obtenerTop10(mesPeriodo),
                obtenerEvolucion(),
                obtenerCuotas(mesPeriodo),
                obtenerExtracto(mesPeriodo),
                obtenerCategorias(),
                obtenerRitmo(mesPeriodo, null, modoRitmo),
                // Desde que el ritmo es la vista principal del panel de
                // evolución, se necesita en cada carga y ya no alcanza con
                // pedirlo al abrir el modal.
                obtenerRitmoHistorico(mesPeriodo),
            ]);

        return { meses, kpis, distribucion, top10, evolucion, cuotas, extracto, categorias,
                 ritmo, ritmoHistorico };
    }

    // ----------------------------------------------------------------
    // IMPORTAR MOVIMIENTOS (desde .xlsx parseado)
    // El XLSX es la fuente de verdad para cada mes que trae: reemplaza todas
    // las filas existentes de esos mes_periodo. Esto evita el problema de
    // montos redondeados en Sheets vs exactos en XLSX que burla el dedup.
    // Un archivo puede traer dos meses (el feed sigue mostrando el ciclo
    // recién cerrado unos días): se reemplazan los dos. Los meses que el
    // archivo no trae no se tocan.
    // ----------------------------------------------------------------
    async function importarMovimientos(movimientos) {
        if (!movimientos.length) return { insertados: 0, duplicados: 0 };

        // Aplicar clasificaciones existentes antes de insertar
        const clasifs = await obtenerTodasClasificaciones();
        const movConClasif = movimientos.map(m => {
            const clave = m.comercio_crudo.trim().toUpperCase();
            const regla = clasifs[clave];
            return {
                ...m,
                user_id:   userId,
                comercio:  regla?.nombre_limpio || m.comercio || null,
                categoria: regla?.categoria     || m.categoria || null,
            };
        });

        const meses = [...new Set(movConClasif.map(m => m.mes_periodo).filter(Boolean))];
        if (!meses.length) return { insertados: 0, duplicados: 0 };

        // Borrar todas las filas existentes de esos meses para reemplazar con el XLSX
        const { error: errDel } = await supabase
            .from('movimientos')
            .delete()
            .eq('user_id', userId)
            .in('mes_periodo', meses);

        if (errDel) throw errDel;

        // Insertar los movimientos del XLSX
        const { data, error } = await supabase
            .from('movimientos')
            .insert(movConClasif)
            .select('id');

        if (error) throw error;

        return {
            insertados: data?.length ?? 0,
            duplicados: 0,
        };
    }

    // ----------------------------------------------------------------
    // CLASIFICACIONES
    // ----------------------------------------------------------------
    async function obtenerTodasClasificaciones() {
        const { data, error } = await supabase
            .from('clasificaciones')
            .select('clave, nombre_limpio, categoria')
            .eq('user_id', userId);

        if (error) throw error;

        const mapa = {};
        data.forEach(r => { mapa[r.clave] = r; });
        return mapa;
    }

    async function obtenerPendientes() {
        const { data, error } = await supabase
            .from('movimientos')
            .select('comercio_crudo, monto_ars, monto_usd')
            .eq('user_id', userId)
            .is('categoria', null);

        if (error) throw error;

        // Un comercio por fila, con lo que suman sus movimientos sin
        // clasificar: la regla se guarda por comercio, así que el monto que
        // importa es el de todo lo que va a recategorizar. Los más grandes
        // primero, que son los que más mueven el donut.
        const porComercio = new Map();
        data.forEach(r => {
            const p = porComercio.get(r.comercio_crudo)
                || { cruda: r.comercio_crudo, ars: 0, usd: 0, cantidad: 0 };
            p.ars      += r.monto_ars != null ? parseFloat(r.monto_ars) : 0;
            p.usd      += r.monto_usd != null ? parseFloat(r.monto_usd) : 0;
            p.cantidad += 1;
            porComercio.set(r.comercio_crudo, p);
        });

        return [...porComercio.values()]
            .sort((a, b) => b.ars - a.ars || b.usd - a.usd)
            .map(p => ({ ...p, limpia: limpiarNombreComercio(p.cruda) }));
    }

    async function obtenerCategorias() {
        const { data, error } = await supabase
            .from('categorias')
            .select('nombre, icono, color')
            .eq('user_id', userId)
            .order('nombre');

        if (error) throw error;
        return data.map(r => ({ nombre: r.nombre, color: r.color }));
    }

    async function guardarClasificacion(clave, nombreLimpio, categoria) {
        // 1. Guardar la regla
        const { error: errClasif } = await supabase
            .from('clasificaciones')
            .upsert({
                user_id:       userId,
                clave:         clave.toUpperCase(),
                nombre_limpio: nombreLimpio,
                categoria,
                updated_at:    new Date().toISOString(),
            }, { onConflict: 'user_id,clave' });

        if (errClasif) throw errClasif;

        // 2. Aplicar a todos los movimientos que tengan ese comercio_crudo
        const { error: errUpdate } = await supabase
            .from('movimientos')
            .update({ comercio: nombreLimpio, categoria })
            .eq('user_id', userId)
            .eq('comercio_crudo', clave);

        if (errUpdate) throw errUpdate;
    }

    async function guardarVariasClasificaciones(reglas) {
        // reglas: [{ clave, nombreLimpio, categoria }]
        for (const r of reglas) {
            await guardarClasificacion(r.clave, r.nombreLimpio, r.categoria);
        }
    }

    // ----------------------------------------------------------------
    // MIGRACIÓN DESDE GOOGLE SHEETS (una sola vez)
    // ----------------------------------------------------------------
    async function migrarDesdeSheets(onProgreso) {
        onProgreso?.('Descargando datos históricos de Google Sheets...');

        // 1. Fetch del CSV
        const resp = await fetch(SHEETS_MIGRATION_URL);
        if (!resp.ok) throw new Error('No se pudo acceder a Google Sheets. ¿El link sigue siendo público?');
        const csvText = await resp.text();

        onProgreso?.('Procesando datos...');

        // 2. Parsear
        const { movimientos, clasificaciones } = Parser.parsearCSVSheets(csvText);

        onProgreso?.(`Importando ${movimientos.length} movimientos históricos...`);

        // 3. Insertar clasificaciones primero
        if (clasificaciones.length > 0) {
            const clasifConUser = clasificaciones.map(c => ({
                ...c,
                user_id: userId,
                updated_at: new Date().toISOString(),
            }));

            const { error } = await supabase
                .from('clasificaciones')
                .upsert(clasifConUser, { onConflict: 'user_id,clave', ignoreDuplicates: false });

            if (error) throw error;
        }

        onProgreso?.(`Importando movimientos (puede tomar unos segundos)...`);

        // 4. Insertar movimientos en lotes de 500
        // Sin onConflict para que el índice de expresión (COALESCE) actúe;
        // ignoreDuplicates: true genera ON CONFLICT DO NOTHING sobre todos los índices únicos.
        const LOTE = 500;
        let insertados = 0;

        for (let i = 0; i < movimientos.length; i += LOTE) {
            const lote = movimientos.slice(i, i + LOTE).map(m => ({
                ...m,
                user_id: userId,
            }));

            const { data, error } = await supabase
                .from('movimientos')
                .upsert(lote, { ignoreDuplicates: true })
                .select('id');

            if (error) throw error;
            insertados += data?.length ?? 0;

            const porcentaje = Math.round(((i + LOTE) / movimientos.length) * 100);
            onProgreso?.(`Importando... ${Math.min(porcentaje, 100)}%`);
        }

        // 5. Insertar categorías por defecto
        await sincronizarCategorias();

        onProgreso?.('¡Migración completada!');

        return {
            movimientos:     movimientos.length,
            insertados,
            clasificaciones: clasificaciones.length,
        };
    }

    // ----------------------------------------------------------------
    // VERIFICAR si ya existe data (para saber si mostrar botón migrar)
    // ----------------------------------------------------------------
    async function tieneData() {
        const { count, error } = await supabase
            .from('movimientos')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', userId);

        if (error) return false;
        return (count ?? 0) > 0;
    }

    // ----------------------------------------------------------------
    // SINCRONIZAR CATEGORÍAS por defecto
    // ----------------------------------------------------------------
    async function sincronizarCategorias() {
        const rows = CATEGORIAS_DEFAULT.map(c => ({
            user_id: userId,
            nombre:  c.nombre,
            icono:   c.icono,
            color:   c.color,
        }));

        await supabase
            .from('categorias')
            .upsert(rows, { onConflict: 'user_id,nombre', ignoreDuplicates: true });
    }

    // ----------------------------------------------------------------
    // UTILIDADES
    // ----------------------------------------------------------------
    function formatearMes(periodo) {
        // '2026-03' → 'Mar 26'
        const [y, m] = periodo.split('-');
        const meses = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
        return `${meses[parseInt(m, 10) - 1]} ${y.slice(2)}`;
    }

    function limpiarNombreComercio(nombre) {
        return nombre
            .replace(/^(MERPAGO\*|DLO\*|PAYU\*AR\*|PEDIDOSYA\*)/i, '')
            .replace(/\s+\w{8,}$/,'')   // quitar hashes al final
            .trim()
            .split(' ')
            .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
            .join(' ');
    }

    // API pública
    return {
        inicializar,
        setUserId,
        getClient,
        // Auth
        loginConGoogle,
        enviarMagicLink,
        obtenerSesion,
        escucharCambiosAuth,
        cerrarSesion,
        // Data
        obtenerMeses,
        obtenerDatosDashboard,
        obtenerExtracto,
        // Se exponen aparte del payload del dashboard: al cambiar el mes de
        // comparación sólo hace falta recalcular ese panel, y el histórico
        // se pide recién cuando se abre el modal de evolución.
        obtenerRitmo,
        obtenerRitmoHistorico,
        // Importación
        importarMovimientos,
        // Clasificaciones
        obtenerPendientes,
        obtenerCategorias,
        guardarClasificacion,
        guardarVariasClasificaciones,
        // Migración
        migrarDesdeSheets,
        tieneData,
        sincronizarCategorias,
    };

})();
