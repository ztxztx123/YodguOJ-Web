// 登录前的令牌仅用于本次登录。认证成功后整页导航，获取新会话绑定的 CSRF 令牌。
(($) => {
  "use strict";
  $("#login-form").on("submit", function (event) {
    event.preventDefault();
    const button = $(this).find("button[type=submit]");
    if (button.prop("disabled")) return;
    button.prop("disabled", true);
    $("#login-error").text("");
    $.ajax({url:this.action, method:"POST", data:$(this).serialize(), dataType:"json"})
      .done(() => location.replace("/"))
      .fail(xhr => {
        $("#login-error").text(xhr.responseJSON?.error || "暂时无法登录，请稍后再试。");
        $("#password").val("").trigger("focus");
        button.prop("disabled", false);
      });
  });
})(jQuery);
