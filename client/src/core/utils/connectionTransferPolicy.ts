interface ConnectionTransferPolicy {
    readOnly?: boolean;
    allowImportExport?: boolean;
}

export function canImportExportConnection(connection: ConnectionTransferPolicy | undefined): boolean {
    return !!connection && !connection.readOnly && connection.allowImportExport !== false;
}
