(function () {
  try {
    var lang = (navigator.language || "es").toLowerCase();
    var dest = lang.indexOf("en") === 0 ? "/en/" : "/es/";
    window.location.replace(dest);
  } catch (e) {
    window.location.replace("/es/");
  }
})();
