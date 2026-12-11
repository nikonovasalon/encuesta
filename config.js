// URL del web app publicado del proyecto A (la que termina en /exec).
// Es la implementación web de la cuenta del salón; con update-deployment no cambia. No es secreta:
// cualquiera que abra la encuesta la ve. El secreto de captura NO va aquí: se ingresa una vez
// en el tablet y queda en su localStorage.
//
// En local, scripts/servidor-dev.js entrega su propia versión de este archivo apuntando al
// backend de desarrollo, así que no hace falta editarlo para probar.
var URL_BACKEND_POR_DEFECTO = 'https://script.google.com/macros/s/AKfycbxn8PF2iAcU6aAdZx9IgM15Ed6nalVKxFKgcIGpWwu40COIG62ETjq-CkMMqDSn3Ntm/exec';
