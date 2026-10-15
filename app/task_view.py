from celery.result import AsyncResult
from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from app.db import get_db

task_bp = Blueprint('task', __name__)


@task_bp.route('/get-progress/<task_id>', methods=['GET'])
def get_progress(task_id):
    from tasks import celery
    from tasks import r15
    total_key = f'parent:{task_id}:total'
    done_key = f'parent:{task_id}:done'
    name_key = f'parent:{task_id}:name'
    error_key = f'parent:{task_id}:error'
    total = r15.get(total_key)
    child_name = r15.get(name_key)
    is_error = r15.get(error_key)
    if total is not None:
        # group父任务
        done = int(r15.get(done_key) or 0)
        total = int(total)
        state = 'SUCCESS' if done >= total else 'PROGRESS'
        if int(is_error):
            state = 'FAILURE'
        meta = {
            'current': done,
            'total': total,
            'name': child_name,
            'status': f'任务进行中{done}/{total}...',
        }
        response = {
            "code": 0,
            "task_id": task_id,
            "state": state,
            # "meta": task_result.info
            "meta": meta,
            'message': '出错了' if state == 'FAILURE' else ''
        }
    else:
        task_result = celery.AsyncResult(task_id)
        # print(f'task_result======================={task_result}')
        meta = task_result.info
        if isinstance(meta, BaseException):
            meta = {
                "error_type": type(meta).__name__,
                "message": str(meta)
            }
        state = task_result.state
        response = {
            "code": 0,
            "task_id": task_id,
            "state": state,
            # "meta": task_result.info
            "meta": meta,
            'message': '出错了' if state == 'FAILURE' else ''
        }
    # print(f'response============================{response}')
    return jsonify(response)


@task_bp.route('/api/stop-task/<task_id>', methods=['POST'])
def stop_task(task_id):
    """
    停止指定的Celery任务
    """
    from tasks import celery as celery_app
    task = celery_app.AsyncResult(task_id)

    # if task.state in ['SUCCESS', 'FAILURE']:
    #     return jsonify({'status': 'error', 'message': '任务已结束，无法停止'}), 400

    # 撤销任务
    # terminate=True 如果任务正在运行，强制杀死worker子进程
    # signal='SIGTERM' (可选) 指定杀死进程的信号，默认是SIGTERM, 也可以用SIGKILL(更暴力)
    # persistent=True 重启后依然记得
    task.revoke(terminate=True, signal='SIGTERM')
    # task.revoke(terminate=True, persistent=True, signal='SIGTERM')

    return jsonify({'status': 'success', 'message': '已发送停止信号'})


@task_bp.route('/api/task-snapshot/<project_id>/<category>', methods=['GET'])
def get_task_snapshot(project_id, category):
    db = get_db()
    cursor = db.cursor()

    cursor.execute("""SELECT task_id, next_task_id, task_type, task1_total, task2_total, current_total, 
                    current_progress, state, title, is_running, alignment_id
                    FROM user_task_snapshot
                    WHERE project_id = %s AND task_category = %s
                    ORDER BY id DESC LIMIT 1""", (int(project_id), category))

    row = cursor.fetchone()
    if not row:
        return jsonify({'status': 'success', 'data': None})

    return jsonify({
        'status': 'success',
        'data': {
            'taskId': row['task_id'],
            'nextTaskId': row['next_task_id'],
            'type': row['task_type'],
            'task1Total': row['task1_total'],
            'task2Total': row['task2_total'],
            'currentTotal': row['current_total'],
            'currentProgress': row['current_progress'],
            'state': row['state'],
            'title': row['title'],
            'isRunning': bool(row['is_running']),
            'alignment_id': row['alignment_id']
        }
    })


@task_bp.route('/api/alignment-task-snapshot/<project_id>/<category>', methods=['GET'])
def get_alignment_task_snapshot(project_id, category):
    db = get_db()
    cursor = db.cursor()

    cursor.execute("""SELECT task_id, next_task_id, task_type, task1_total, task2_total, current_total, 
                    current_progress, state, title, is_running, alignment_id
                    FROM user_task_snapshot
                    WHERE project_id = %s AND task_category = %s AND (is_running = 1 OR state= 'FAILURE')
                    ORDER BY id ASC""", (int(project_id), category))

    rows = cursor.fetchall()
    if not rows:
        return jsonify({'status': 'success', 'data': None})

    tasks = []
    for row in rows:
        tasks.append({
            'taskId': row['task_id'],
            'nextTaskId': row['next_task_id'],
            'type': row['task_type'],
            'task1Total': row['task1_total'],
            'task2Total': row['task2_total'],
            'currentTotal': row['current_total'],
            'currentProgress': row['current_progress'],
            'state': row['state'],
            'title': row['title'],
            'isRunning': bool(row['is_running']),
            'alignment_id': row['alignment_id']
        })
    return jsonify({'status': 'success', 'data': tasks})


@task_bp.route('/api/task-snapshot/clear', methods=['POST'])
@login_required
def clear_task_snapshot():
    user_id = current_user.user_id
    project_id = request.json.get('project_id')
    category = request.json.get('category')
    is_admin = True if current_user.role == 'admin' else False
    db = get_db()
    cursor = db.cursor()
    if is_admin:
        cursor.execute("""
            UPDATE user_task_snapshot
            SET is_running = 0, state = 'SUCCESS'
            WHERE project_id = %s AND task_category = %s
        """, (project_id, category))
    else:
        cursor.execute("""
            UPDATE user_task_snapshot
            SET is_running = 0, state = 'SUCCESS'
            WHERE user_id = %s AND project_id = %s AND task_category = %s
        """, (user_id, project_id, category))

    return jsonify({'status': 'success'})


@task_bp.route('/api/upload-task-running/<int:project_id>', methods=['GET'])
@login_required
def upload_task_running(project_id):
    db = get_db()
    cursor = db.cursor()
    cursor.execute("""
        SELECT task_id, title FROM user_task_snapshot
        WHERE project_id = %s AND task_category = 'upload' AND is_running = 1
        ORDER BY id DESC
    """, (project_id,))
    rows = cursor.fetchall()
    return jsonify({'status': 'success', 'data': [
        {'taskId': r['task_id'], 'title': r['title']} for r in rows
    ]})


@task_bp.route('/api/upload-task-status/<task_id>', methods=['GET'])
@login_required
def upload_task_status(task_id):
    db = get_db()
    cursor = db.cursor()
    cursor.execute("""
        SELECT state, title, current_progress, is_running
        FROM user_task_snapshot
        WHERE task_id = %s LIMIT 1
    """, (task_id,))
    row = cursor.fetchone()
    if not row:
        return jsonify({'status': 'success', 'data': None})
    return jsonify({'status': 'success', 'data': {
        'state': row['state'],
        'title': row['title'],
        'currentProgress': row['current_progress'],
        'isRunning': bool(row['is_running'])
    }})
