"""只向客户端返回可公开的业务错误，内部异常由 Flask 记录。"""


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status
