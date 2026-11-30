import { NextRequest, NextResponse } from "next/server";
import { esquemaRegistro } from "@/lib/validaciones";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { permitirIntento } from "@/lib/rateLimit";

const MAX_INTENTOS_NUMERO = 8;

export async function POST(request: NextRequest) {
  // 0. Rate limiting por IP
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ??
    request.headers.get("x-real-ip") ??
    "desconocida";

  if (!permitirIntento(ip)) {
    return NextResponse.json(
      { error: "Demasiados intentos. Espera unos minutos e intenta de nuevo." },
      { status: 429 }
    );
  }

  // 1. Leer el FormData
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "Cuerpo de la petición inválido." }, { status: 400 });
  }

  // 2. Verificar el token de Turnstile con Cloudflare
  const turnstileToken = formData.get("turnstileToken");
  if (typeof turnstileToken !== "string" || !turnstileToken) {
    return NextResponse.json(
      { error: "Verificación de seguridad no completada. Recarga la página e intenta de nuevo." },
      { status: 400 }
    );
  }

  const verificacion = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: process.env.TURNSTILE_SECRET_KEY,
      response: turnstileToken,
    }),
  });

  const resultadoVerificacion = await verificacion.json();

  if (!resultadoVerificacion.success) {
    return NextResponse.json(
      { error: "No se pudo verificar que eres una persona real. Intenta de nuevo." },
      { status: 403 }
    );
  }

  // 3. Reconstruir los datos y validar con el mismo esquema de Zod
  const datosCrudos = {
    escuderia_id: formData.get("escuderia_id"),
    nombre_completo: formData.get("nombre_completo"),
    lugar_procedencia: formData.get("lugar_procedencia"),
    congregacion: formData.get("congregacion"),
    telefono: formData.get("telefono"),
    necesita_hospedaje: formData.get("necesita_hospedaje") === "true",
    dia_llegada: formData.get("dia_llegada") || undefined,
    medio_transporte: formData.get("medio_transporte") || undefined,
    necesita_transporte_central: formData.get("necesita_transporte_central") === "true",
  };

  const resultado = esquemaRegistro.safeParse(datosCrudos);
  if (!resultado.success) {
    return NextResponse.json(
      { error: "Datos inválidos.", detalles: resultado.error.flatten().fieldErrors },
      { status: 400 }
    );
  }
  const datos = resultado.data;

  // 4. Insertar con numero_corredor aleatorio y reintentos ante colisiones
  let insertado = false;
  let intento = 0;

  while (!insertado && intento < MAX_INTENTOS_NUMERO) {
    intento++;
    const numeroCorredor = Math.floor(Math.random() * 999) + 1;

    const { error } = await supabaseAdmin.from("registros").insert({
      escuderia_id: datos.escuderia_id,
      nombre_completo: datos.nombre_completo,
      lugar_procedencia: datos.lugar_procedencia,
      congregacion: datos.congregacion,
      telefono: datos.telefono,
      necesita_hospedaje: datos.necesita_hospedaje,
      dia_llegada: datos.dia_llegada ?? null,
      medio_transporte: datos.medio_transporte ?? null,
      necesita_transporte_central: datos.necesita_transporte_central,
      numero_corredor: numeroCorredor,
    });

    if (!error) {
      insertado = true;
      break;
    }

    if (error.code === "23505") {
      if (error.message.includes("telefono")) {
        return NextResponse.json(
          { error: "Ya existe un registro con este número de teléfono." },
          { status: 409 }
        );
      }
      if (error.message.includes("numero_corredor")) {
        // Colisión de número aleatorio: reintentamos con otro número
        continue;
      }
    }

    console.error("Error al insertar registro:", error.message);
    return NextResponse.json(
      { error: "Ocurrió un error al guardar tu registro. Intenta de nuevo." },
      { status: 500 }
    );
  }

  if (!insertado) {
    console.error("No se pudo asignar numero_corredor tras varios intentos.");
    return NextResponse.json(
      { error: "Ocurrió un error al guardar tu registro. Intenta de nuevo." },
      { status: 500 }
    );
  }

  // 5. Éxito
  return NextResponse.json({ ok: true }, { status: 201 });
}