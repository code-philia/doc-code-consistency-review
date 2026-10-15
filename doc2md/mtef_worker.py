import sys
import json


def main():
    try:
        from doc2md.mtef import MTEF
        content = sys.stdin.buffer.read()
        mtef, err = MTEF.OpenBytes(content)
        if mtef:
            latex_str = mtef.Translate()
            print(json.dumps({"success": True, "latex": latex_str}))
        else:
            print(json.dumps({"success": False, "error": str(err)}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))


if __name__ == '__main__':
    main()
