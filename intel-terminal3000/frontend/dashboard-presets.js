(() => {
    const picker = document.getElementById('dashboardPresets');
    const storageKey = 'intel3000.cyberdash.presets';
    const open = document.getElementById('openDashboardPresets');

    function addButton(container, name, action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn';
        button.textContent = name;
        button.addEventListener('click', action);
        container.append(button);
    }

    function showPicker() {
        const savedDashboards = document.getElementById('savedDashboardPresets');
        const cyberPresets = document.getElementById('savedCyberPresets');
        savedDashboards.replaceChildren();
        cyberPresets.replaceChildren();

        for (const dashboard of state.dashboards) {
            addButton(savedDashboards, dashboard.name, async () => {
                picker.close();
                await window.switchPage('custom');
                await loadDashboard(dashboard.id);
                document.getElementById('dashboardSelector').value = dashboard.id;
            });
        }
        try {
            const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
            for (const preset of saved) {
                const link = document.createElement('a');
                link.href = 'cyberdash.html?' + new URLSearchParams({preset: preset.id});
                link.className = 'btn';
                link.textContent = preset.name;
                cyberPresets.append(link);
            }
        } catch {
            // An unavailable browser store does not affect server dashboards.
        }
        picker.showModal();
    }

    open.addEventListener('click', showPicker);
    document.getElementById('createDashboardPreset').addEventListener('click', () => {
        picker.close();
        openDashboardModal();
    });
})();
