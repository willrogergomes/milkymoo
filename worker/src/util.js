// Pequenos auxiliares das gravações
import { Recusa } from "./firestore.js";
export const txt = (v) => (v === null || v === undefined ? "" : String(v).trim());
export const sucesso = (versao, extra) => ({ success: true, versao: versao || "", ...extra });
export const falha = (error) => new Recusa({ success: false, error });
export const trocar = (lista, item) => (lista.some((x) => x.id === item.id) ? lista.map((x) => (x.id === item.id ? item : x)) : [...lista, item]);
