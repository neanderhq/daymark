// Belongs into the root layout's <head>. The browser tells its listeners about the Back button in the order they came,
// and the router would already have closed a form with typed text. So this one comes first, see back-guard.ts.
export const backScript = `addEventListener("popstate",function(event){if(window.askBeforeBack)window.askBeforeBack(event)});`
