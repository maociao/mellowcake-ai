// Notifications. Loaded by the generated service worker (see next.config.ts).
// Holds no user data: it shows what the server pushes and reports a tap on "Done".

self.addEventListener('push', event => {
    let data = {};
    try { data = event.data ? event.data.json() : {}; } catch (e) { /* shown with defaults */ }
    const title = typeof data.title === 'string' && data.title ? data.title : 'Mellowcake';
    const options = {
        body: typeof data.body === 'string' ? data.body : '',
        icon: '/icons/icon-192x192.png',
        badge: '/icons/icon-192x192.png',
        tag: typeof data.tag === 'string' ? data.tag : undefined,
        renotify: !!data.tag,
        data: {
            url: typeof data.url === 'string' ? data.url : '/',
            runId: Number.isInteger(data.runId) ? data.runId : null,
            sessionId: Number.isInteger(data.sessionId) ? data.sessionId : null,
        },
        actions: Number.isInteger(data.runId) ? [{ action: 'done', title: 'Done' }] : [],
    };
    event.waitUntil(Promise.all([
        self.registration.showNotification(title, options),
        // An open chat page fetches the new message straight away.
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then(pages => pages.forEach(page => page.postMessage({ type: 'mellowcake-push', url: options.data.url }))),
    ]));
});

self.addEventListener('notificationclick', event => {
    const { url, runId, sessionId } = event.notification.data || {};
    event.notification.close();

    if (event.action === 'done' && runId) {
        event.waitUntil(
            fetch('/api/reminders/runs/' + encodeURIComponent(runId), { method: 'POST', credentials: 'same-origin' })
                .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
                .then(pages => pages.forEach(page => page.postMessage({ type: 'mellowcake-push', url })))
                .catch(() => { /* the button in the chat still works */ }),
        );
        return;
    }

    // Only ever open a page of this app.
    let target = self.location.origin + '/';
    try {
        const wanted = new URL(typeof url === 'string' ? url : '/', self.location.origin);
        if (wanted.origin === self.location.origin) target = wanted.href;
    } catch (e) { /* the start page */ }
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(pages => {
            const open = pages.find(page => page.url === target) || pages[0];
            if (!open) return self.clients.openWindow(target);
            return open.focus()
                .then(page => (page.url === target ? page : page.navigate(target)))
                // The page switches to the chat the message is in, if it shows another one.
                .then(page => { if (page) page.postMessage({ type: 'mellowcake-open', url, sessionId }); })
                .catch(() => self.clients.openWindow(target));
        }),
    );
});
