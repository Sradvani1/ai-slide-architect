export const getOwnerDisplayName = (ownerData?: { displayName?: string | null }) => {
    const name = ownerData?.displayName?.trim();
    return name || 'A teacher';
};
