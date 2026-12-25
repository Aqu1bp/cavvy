// Phones paired with this Cavvy.

/** A phone this machine lets in (src/link). */
export interface PhoneInfo {
    /** Its public key. */
    id: string;
    name: string;
    addedAt: number;
    /** When it last connected. */
    seenAt?: number;
    connected: boolean;
}

/** `code`: the pairing code on screen, as its QR says it. */
export interface PhonesState {
    phones: PhoneInfo[];
    code?: { url: string; expiresAt: number };
}

/** Where a machine is found by a phone, and what it's called: `id` its public key, `platform` its icon. */
export interface MachineCardInfo {
    id: string;
    relay?: string;
    name: string;
    platform: string;
}

export interface PhonesMethods {
    /** The phones this machine lets in. */
    "phones.state": { params: Record<string, never>; result: PhonesState };
    /** A new pairing code, good once, for two minutes; and off the screen again. */
    "phones.showCode": { params: Record<string, never>; result: PhonesState };
    "phones.hideCode": { params: Record<string, never>; result: null };
    /** No longer let in, here and on the user's servers: what it has open is cut now. */
    "phones.remove": { params: { id: string }; result: null };
    /** On a server, from the user's own computer: lets in a phone paired there. */
    "phones.allow": { params: { id: string; name: string; pairedAt?: number }; result: MachineCardInfo };
    /** On a server, from the user's own computer: the phones only it had let in go (the server is being removed there). */
    "phones.leave": { params: Record<string, never>; result: null };
}
