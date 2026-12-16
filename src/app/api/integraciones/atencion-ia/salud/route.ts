import { NextResponse, type NextRequest } from "next/server";
import { validarAccesoIntegracion } from "@/lib/integraciones/atencion-ia";

export async function GET(request: NextRequest) {
  const errorAcceso = validarAccesoIntegracion(request);
  if (errorAcceso) return errorAcceso;

  return NextResponse.json({ ok: true });
}
