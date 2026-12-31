import {
	alert,
	confirm,
	localWebExtAlertHtml,
	prompt,
} from 'webext-alert';

localWebExtAlertHtml('webext-alert/index.html');

const functions = {alert, confirm, prompt};

// The tests drive the library through `runner.html`, because the popups are only used in the service worker
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (!message?.testCall) {
		return false;
	}

	functions[message.testCall](...message.args)
		.then(value => {
			sendResponse({value: value ?? null});
		})
		.catch(error => {
			sendResponse({error: String(error)});
		});
	return true;
});
