/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { t } from '../../../../common/voxI18n.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FeatureName, isFeatureNameDisabled, modelSelectionsEqual, displayInfoOfProviderName } from '../../../../../../../workbench/contrib/vox/common/voxSettingsTypes.js'
import { useSettingsState, useAccessor } from '../util/services.js'
import { VoxCustomDropdownBox } from '../util/inputs.js'
import { VOX_OPEN_SETTINGS_ACTION_ID } from '../../../voxSettingsPane.js'
import { modelFilterOfFeatureName, ModelOption } from '../../../../../../../workbench/contrib/vox/common/voxSettingsService.js'
import { WarningBox } from './WarningBox.js'
import ErrorBoundary from '../sidebar-tsx/ErrorBoundary.js'

const optionsEqual = (m1: ModelOption[], m2: ModelOption[]) => {
	if (m1.length !== m2.length) return false
	for (let i = 0; i < m1.length; i++) {
		if (!modelSelectionsEqual(m1[i].selection, m2[i].selection)) return false
		if (m1[i].description !== m2[i].description) return false
	}
	return true
}

const ModelSelectBox = ({ options, featureName, className }: { options: ModelOption[], featureName: FeatureName, className: string }) => {
	const accessor = useAccessor()
	const voxSettingsService = accessor.get('IVoxSettingsService')
	const settingsState = useSettingsState()

	const selection = settingsState.modelSelectionOfFeature[featureName]

	const selectedOption = useMemo<ModelOption>(() => {
		if (!selection) return options[0]
		return options.find(opt => modelSelectionsEqual(opt.selection, selection)) || options[0]
	}, [selection, options])

	const onChangeOption = useCallback((newOption: ModelOption) => {
		voxSettingsService.setModelSelectionOfFeature(featureName, newOption.selection)
	}, [voxSettingsService, featureName])

	return (
		<VoxCustomDropdownBox
			options={options}
			selectedOption={selectedOption}
			onChangeOption={onChangeOption}
			getOptionDisplayName={(option) => selection ? option.selection.modelName : t("Select AI or model")}
			getOptionDropdownName={(option) => option.selection.modelName}
			getOptionDropdownDetail={(option) => {
				const title = displayInfoOfProviderName(option.selection.providerName).title
				return option.description ? `${title} · ${option.description}` : title
			}}
			getOptionsEqual={(a, b) => a.selection.providerName === b.selection.providerName && a.selection.modelName === b.selection.modelName}
			className={className}
			matchInputWidth={false}
			ariaLabel={t("Select AI or model")}
		/>
	)
}


const MemoizedModelDropdown = ({ featureName, className }: { featureName: FeatureName, className: string }) => {
	const settingsState = useSettingsState()
	const oldOptionsRef = useRef<ModelOption[]>([])
	const [memoizedOptions, setMemoizedOptions] = useState(oldOptionsRef.current)

	const { filter, emptyMessage } = modelFilterOfFeatureName[featureName]

	useEffect(() => {
		const oldOptions = oldOptionsRef.current
		const newOptions = settingsState._modelOptions.filter((o) => filter(o.selection, { chatMode: settingsState.globalSettings.chatMode, overridesOfModel: settingsState.overridesOfModel }))

		if (!optionsEqual(oldOptions, newOptions)) {
			setMemoizedOptions(newOptions)
		}
		oldOptionsRef.current = newOptions
		// VOX: anche la modalità e le personalizzazioni dei modelli cambiano l'elenco (per esempio il filtro FIM del completamento)
	}, [settingsState._modelOptions, settingsState.globalSettings.chatMode, settingsState.overridesOfModel, filter])

	if (memoizedOptions.length === 0) { // Pretty sure this will never be reached unless filter is enabled
		return <WarningBox text={emptyMessage?.message || t("No models available")} />
	}

	return <ModelSelectBox featureName={featureName} options={memoizedOptions} className={className} />

}

export const ModelDropdown = ({ featureName, className }: { featureName: FeatureName, className: string }) => {
	const settingsState = useSettingsState()

	const accessor = useAccessor()
	const commandService = accessor.get('ICommandService')

	const openSettings = () => { commandService.executeCommand(VOX_OPEN_SETTINGS_ACTION_ID); };

	const { filter, emptyMessage } = modelFilterOfFeatureName[featureName]

	const isDisabled = isFeatureNameDisabled(featureName, settingsState)
	if (isDisabled && !settingsState._modelOptions.some(o => filter(o.selection, { chatMode: settingsState.globalSettings.chatMode, overridesOfModel: settingsState.overridesOfModel })))
		return <WarningBox onClick={openSettings} text={
			emptyMessage && emptyMessage.priority === 'always' ? emptyMessage.message :
				isDisabled === 'needToEnableModel' ? t("Enable a model")
					: isDisabled === 'addModel' ? t("Add a model")
						: (isDisabled === 'addProvider' || isDisabled === 'notFilledIn' || isDisabled === 'providerNotAutoDetected') ? t("Provider required")
							: t("Provider required")
		} />

	return <ErrorBoundary>
		<MemoizedModelDropdown featureName={featureName} className={className} />
	</ErrorBoundary>
}
