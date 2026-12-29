export function reconcileSelectableRoles(currentRoleIds, selectableRoleIds, selectedRoleIds) {
  const selectableRoles = new Set(selectableRoleIds);
  const selectedRoles = new Set(selectedRoleIds);
  if ([...selectedRoles].some((roleId) => !selectableRoles.has(roleId))) {
    throw new Error('Un rôle sélectionné n’est pas autorisé par ce panneau.');
  }

  const currentRoles = new Set(currentRoleIds);
  return {
    addRoleIds: [...selectedRoles].filter((roleId) => !currentRoles.has(roleId)),
    removeRoleIds: [...selectableRoles].filter((roleId) =>
      currentRoles.has(roleId) && !selectedRoles.has(roleId)
    )
  };
}
